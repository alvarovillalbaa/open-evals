"""Bind terminal provider responses to blind, pinned BFCL inputs."""

from __future__ import annotations

import re
from typing import Any

from open_evals_engine.artifacts import (
    PLAN_BYTES,
    RECORD_BYTES,
    ArtifactError,
    _fields,
    _identifier,
    encode_artifact,
    parse_artifact,
    read_matrix_plan,
    validate_json,
)
from open_evals_engine.bfcl import _digest, _pin, bfcl_inputs, bfcl_matrix
from open_evals_engine.bfcl_requests import read_generation, render_request
from open_evals_engine.evaluators.bfcl import _valid_name

BFCL_PROVIDER_BIND_BYTES = 16 * 1024 * 1024
BFCL_PROVIDER_VERIFY_BYTES = BFCL_PROVIDER_BIND_BYTES + PLAN_BYTES + 8192
_RESPONSE_BYTES = 256 * 1024
_WIRE_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_-]{0,63}")
_OPAQUE_ID = re.compile(r"[A-Za-z0-9_.:+/=-]{1,256}")
_SOURCE_FIELDS = {"source", "expected_fingerprint"}
_PLAN_FIELDS = _SOURCE_FIELDS | {"profile", "model"}
_PLAN_OPTIONAL = {"generation"}
_MATRIX_FIELDS = _SOURCE_FIELDS | {"dataset", "eval_set", "threshold"}
_FunctionCall = tuple[str | None, Any, dict]


def _alias_tools(tools: list[dict]) -> tuple[list[dict], dict[str, str]]:
    used = {tool["name"] for tool in tools if _WIRE_NAME.fullmatch(tool["name"])}
    aliased, names = [], {}
    suffix = 0
    for tool in tools:
        original = tool["name"]
        alias = original
        if not _WIRE_NAME.fullmatch(original):
            alias = original.replace(".", "_")
            if not _WIRE_NAME.fullmatch(alias) or alias in used:
                while f"bfcl_fn_{suffix}" in used:
                    suffix += 1
                alias = f"bfcl_fn_{suffix}"
            used.add(alias)
        aliased.append({**tool, "name": alias})
        names[alias] = original
    return aliased, names


def plan_bfcl_provider(value: Any) -> dict:
    request = _fields(value, _PLAN_FIELDS, _PLAN_FIELDS | _PLAN_OPTIONAL)
    profile, model = request["profile"], _identifier(request["model"])
    if not isinstance(profile, str) or profile not in _DECODERS:
        raise ArtifactError("unsupported_bfcl_provider_profile")
    inputs = bfcl_inputs({key: request[key] for key in _SOURCE_FIELDS})
    generation = (
        read_generation(profile, request["generation"])
        if "generation" in request
        else None
    )
    header = {
        "schema": "open-evals-bfcl-provider-plan-v2"
        if generation is not None
        else "open-evals-bfcl-provider-plan-v1",
        "profile": profile,
        "model": model,
        "source_fingerprint": inputs["source_fingerprint"],
    }
    if generation is not None:
        header["generation"] = generation
    rows = []
    for row in inputs["rows"]:
        tools, names = _alias_tools(row["input"]["tools"])
        packet = {
            "row_id": row["row_id"],
            "tool_names": names,
        }
        if generation is None:
            packet["input"] = {**row["input"], "tools": tools}
        else:
            packet["request"] = render_request(
                profile, generation, row["input"]["messages"], tools
            )
        rows.append(
            {
                **packet,
                "request_fingerprint": _digest(encode_artifact({**header, **packet})),
            }
        )
    body = {**header, "rows": rows}
    encoded = encode_artifact(body)
    if generation is not None and len(encoded) + 128 > RECORD_BYTES:
        raise ArtifactError("bfcl_provider_plan_too_large")
    return {**body, "fingerprint": _digest(encoded)}


def _object(value: Any) -> dict:
    if not isinstance(value, dict):
        raise ArtifactError("invalid_bfcl_provider_response")
    return value


def _objects(values: Any) -> list[dict]:
    if not isinstance(values, list):
        raise ArtifactError("invalid_bfcl_provider_response")
    return [_object(value) for value in values]


def _only_object(values: Any) -> dict:
    items = _objects(values)
    if len(items) != 1:
        raise ArtifactError("ambiguous_bfcl_provider_response")
    return items[0]


def _identity(value: Any) -> str:
    if not isinstance(value, str) or not _OPAQUE_ID.fullmatch(value):
        raise ArtifactError("invalid_bfcl_provider_identity")
    return value


def _terminal(condition: bool) -> None:
    if not condition:
        raise ArtifactError("unusable_bfcl_provider_response")


def _arguments(value: Any) -> dict:
    if not isinstance(value, str):
        raise ArtifactError("invalid_bfcl_function_arguments")
    return _object(parse_artifact(value.encode("utf-8"), _RESPONSE_BYTES))


def _openai_responses(response: dict) -> list[_FunctionCall]:
    _terminal(
        response.get("object") == "response"
        and response.get("status") == "completed"
        and response.get("error") is None
        and response.get("incomplete_details") is None
    )
    outputs = _objects(response.get("output"))
    _terminal(bool(outputs))
    calls = []
    has_result = False
    for item in outputs:
        kind = item.get("type")
        if kind == "reasoning":
            continue
        _terminal(item.get("status", "completed") == "completed")
        if kind == "function_call":
            _terminal(
                item.get("caller") in (None, {"type": "direct"})
                and item.get("namespace") in (None, "")
                and item.get("async", False) is False
            )
            calls.append(
                (
                    _identity(item.get("call_id")),
                    item.get("name"),
                    _arguments(item.get("arguments")),
                )
            )
        elif kind == "message":
            content = _objects(item.get("content"))
            _terminal(
                item.get("role") == "assistant"
                and bool(content)
                and all(
                    block.get("type") == "output_text"
                    and isinstance(block.get("text"), str)
                    for block in content
                )
            )
        else:
            raise ArtifactError("unsupported_bfcl_provider_output")
        has_result = True
    _terminal(has_result)
    return calls


def _openai_chat(response: dict) -> list[_FunctionCall]:
    _terminal(response.get("object") == "chat.completion")
    choice = _only_object(response.get("choices"))
    message = _object(choice.get("message"))
    _terminal(
        type(choice.get("index")) is int
        and choice["index"] == 0
        and message.get("role") == "assistant"
        and message.get("function_call") is None
        and message.get("refusal") in (None, "")
        and message.get("audio") is None
    )
    tools = message.get("tool_calls")
    calls = []
    for tool in _objects([] if tools is None else tools):
        _terminal(tool.get("type") == "function")
        function = _object(tool.get("function"))
        calls.append(
            (
                _identity(tool.get("id")),
                function.get("name"),
                _arguments(function.get("arguments")),
            )
        )
    _terminal(
        choice.get("finish_reason") == ("tool_calls" if calls else "stop")
        and (bool(calls) or isinstance(message.get("content"), str))
    )
    return calls


def _anthropic_messages(response: dict) -> list[_FunctionCall]:
    _terminal(response.get("type") == "message" and response.get("role") == "assistant")
    calls = []
    for item in _objects(response.get("content")):
        kind = item.get("type")
        if kind == "tool_use":
            _terminal(item.get("caller") in (None, {"type": "direct"}))
            calls.append(
                (
                    _identity(item.get("id")),
                    item.get("name"),
                    _object(item.get("input")),
                )
            )
        elif kind == "text":
            _terminal(isinstance(item.get("text"), str))
        elif kind not in ("thinking", "redacted_thinking"):
            raise ArtifactError("unsupported_bfcl_provider_output")
    _terminal(response.get("stop_reason") == ("tool_use" if calls else "end_turn"))
    return calls


def _gemini_generate_content(response: dict) -> list[_FunctionCall]:
    feedback = _object(response.get("promptFeedback", {}))
    candidate = _only_object(response.get("candidates"))
    content = _object(candidate.get("content"))
    index = candidate.get("index", 0)
    _terminal(
        feedback.get("blockReason") in (None, "BLOCK_REASON_UNSPECIFIED")
        and type(index) is int
        and index == 0
        and candidate.get("finishReason") == "STOP"
        and content.get("role") == "model"
        and all(
            rating.get("blocked", False) is False
            for rating in _objects(candidate.get("safetyRatings", []))
        )
    )
    parts = _objects(content.get("parts"))
    _terminal(bool(parts))
    calls = []
    for part in parts:
        payload = part.keys() - {"thought", "thoughtSignature"}
        if payload == {"functionCall"}:
            _terminal(part.get("thought", False) is False)
            function = _object(part["functionCall"])
            call_id = _identity(function["id"]) if "id" in function else None
            calls.append(
                (
                    call_id,
                    function.get("name"),
                    _object(function.get("args", {})),
                )
            )
        elif payload != {"text"} or not isinstance(part["text"], str):
            raise ArtifactError("unsupported_bfcl_provider_output")
    return calls


_DECODERS = {
    "openai-responses": ("id", "model", _openai_responses),
    "openai-chat-completions": ("id", "model", _openai_chat),
    "anthropic-messages": ("id", "model", _anthropic_messages),
    "gemini-generate-content": ("responseId", "modelVersion", _gemini_generate_content),
}


def archived_response_bytes(value: Any, fingerprint: Any) -> bytes:
    if not isinstance(value, str):
        raise ArtifactError("invalid_bfcl_provider_response")
    try:
        raw = value.encode("utf-8")
        if len(raw) > _RESPONSE_BYTES:
            raise ArtifactError("artifact_too_large")
        if _digest(raw) != _pin(fingerprint):
            raise ArtifactError("bfcl_provider_response_pin_mismatch")
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc
    return raw


def _decode(response: dict, plan: dict, names: dict[str, str]) -> tuple[str, list]:
    identity_key, model_key, decode = _DECODERS[plan["profile"]]
    if response.get(model_key) != plan["model"]:
        raise ArtifactError("bfcl_provider_model_mismatch")
    identity = _identity(response.get(identity_key))
    decoded = decode(response)
    call_ids = [call_id for call_id, _, _ in decoded if call_id is not None]
    if len(decoded) > 128 or len(set(call_ids)) != len(call_ids):
        raise ArtifactError("invalid_bfcl_provider_call_coverage")
    output = []
    for _, name, arguments in decoded:
        if not isinstance(name, str) or not _WIRE_NAME.fullmatch(name):
            raise ArtifactError("invalid_bfcl_provider_tool_name")
        output.append({"name": names.get(name, name), "arguments": arguments})
    return identity, output


def decode_provider_observation(plan: dict, packet: dict, raw: bytes) -> dict:
    """Collect only decoded calls and provenance from the terminal response."""
    digest = _digest(raw)
    response = _object(parse_artifact(raw, _RESPONSE_BYTES))
    try:
        validate_json(response)
        identity, output = _decode(response, plan, packet["tool_names"])
        validate_json(output)
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc
    return {
        "row_id": packet["row_id"],
        "response_sha256": digest,
        "response_id": identity,
        "output": output,
    }


def bind_provider_observations(request: dict, plan: dict, observations: Any) -> dict:
    """Build the scoring matrix from canonical per-row observations."""
    packets = {row["row_id"]: row for row in plan["rows"]}
    if not isinstance(observations, list) or len(observations) != len(packets):
        raise ArtifactError("bfcl_provider_row_coverage_mismatch")
    native = "generation" in plan
    fields = {"row_id", "response_sha256", "response_id", "output"}
    metadata, outputs, response_ids = {}, [], set()
    for raw in observations:
        item = _fields(raw, fields, fields)
        row_id = _identifier(item["row_id"])
        if row_id not in packets or row_id in metadata:
            raise ArtifactError("bfcl_provider_row_coverage_mismatch")
        identity = _identity(item["response_id"])
        if identity in response_ids:
            raise ArtifactError("duplicate_bfcl_provider_response")
        response_ids.add(identity)
        output = item["output"]
        if not isinstance(output, list) or len(output) > 128:
            raise ArtifactError("invalid_bfcl_provider_call_coverage")
        for raw_call in output:
            call = _fields(raw_call, {"name", "arguments"}, {"name", "arguments"})
            _object(call["arguments"])
            if not _valid_name(call["name"]):
                raise ArtifactError("invalid_bfcl_provider_tool_name")
        outputs.append({"row_id": row_id, "output": output})
        metadata[row_id] = {
            "profile": plan["profile"],
            "model": plan["model"],
            "plan_fingerprint": plan["fingerprint"],
            "request_fingerprint": packets[row_id]["request_fingerprint"],
            "response_sha256": _pin(item["response_sha256"]),
            "response_id": identity,
        }
        if native:
            metadata[row_id]["request_body_sha256"] = packets[row_id]["request"][
                "body_sha256"
            ]
    matrix = bfcl_matrix(
        {**{key: request[key] for key in _MATRIX_FIELDS}, "outputs": outputs}
    )
    for row in matrix["rows"]:
        row["metadata"]["bfcl_provider"] = metadata[row["row_id"]]
    body = {
        "schema": "open-evals-bfcl-provider-binding-v2"
        if native
        else "open-evals-bfcl-provider-binding-v1",
        "matrix": read_matrix_plan(matrix)[0],
    }
    return {**body, "fingerprint": _digest(encode_artifact(body))}


def bind_bfcl_provider(value: Any) -> dict:
    fields = _PLAN_FIELDS | _MATRIX_FIELDS | {"expected_plan_fingerprint", "responses"}
    request = _fields(value, fields, fields | _PLAN_OPTIONAL)
    plan = plan_bfcl_provider(
        {key: request[key] for key in request.keys() & (_PLAN_FIELDS | _PLAN_OPTIONAL)}
    )
    native = "generation" in plan
    if plan["fingerprint"] != _pin(request["expected_plan_fingerprint"]):
        raise ArtifactError("bfcl_provider_plan_pin_mismatch")
    packets = {row["row_id"]: row for row in plan["rows"]}
    receipts = request["responses"]
    if not isinstance(receipts, list) or len(receipts) != len(packets):
        raise ArtifactError("bfcl_provider_row_coverage_mismatch")
    fields = {"row_id", "request_fingerprint", "response_sha256", "response_json"}
    if native:
        fields.add("request_body_sha256")
    observations = []
    seen = set()
    for item in receipts:
        receipt = _fields(item, fields, fields)
        row_id = _identifier(receipt["row_id"])
        if row_id not in packets or row_id in seen:
            raise ArtifactError("bfcl_provider_row_coverage_mismatch")
        seen.add(row_id)
        packet = packets[row_id]
        if packet["request_fingerprint"] != _pin(receipt["request_fingerprint"]):
            raise ArtifactError("bfcl_provider_request_pin_mismatch")
        if native and packet["request"]["body_sha256"] != _pin(
            receipt["request_body_sha256"]
        ):
            raise ArtifactError("bfcl_provider_request_body_pin_mismatch")
        observations.append(
            decode_provider_observation(
                plan,
                packet,
                archived_response_bytes(
                    receipt["response_json"], receipt["response_sha256"]
                ),
            )
        )
    return bind_provider_observations(request, plan, observations)


def verify_bfcl_provider(value: Any) -> dict:
    fields = {"request", "record", "expected_record_fingerprint"}
    request = _fields(value, fields, fields)
    derived = bind_bfcl_provider(request["request"])
    expected = _pin(request["expected_record_fingerprint"])
    try:
        validate_json(request["record"])
        matches = encode_artifact(derived) == encode_artifact(request["record"])
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc
    if derived["fingerprint"] != expected or not matches:
        raise ArtifactError("bfcl_provider_binding_replay_mismatch")
    return {"verified": True, "fingerprint": expected}
