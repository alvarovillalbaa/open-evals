"""Compile blind BFCL inputs into deterministic provider HTTP request bodies."""

from __future__ import annotations

import re
from typing import Any

from open_evals_engine.artifacts import (
    ArtifactError,
    _bounded_number,
    _fields,
    _identifier,
    encode_artifact,
    validate_json,
)
from open_evals_engine.bfcl import _digest

_MODEL_SEGMENT = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}")
_TYPES = {
    "any": "string",
    "array": "array",
    "boolean": "boolean",
    "dict": "object",
    "float": "number",
    "integer": "integer",
    "string": "string",
    "tuple": "array",
}
_ANNOTATIONS = {
    "default",
    "description",
    "enum",
    "format",
    "minItems",
    "maxItems",
    "minimum",
    "maximum",
    "required",
}
_SCHEMA_FIELDS = _ANNOTATIONS | {"type", "items", "optional", "properties"}
_OPENAI_ORIGIN = "https://api.openai.com"


def read_generation(profile: str, value: Any) -> dict:
    fields = {"request_model", "max_output_tokens"}
    allowed = fields if profile == "anthropic-messages" else fields | {"temperature"}
    generation = _fields(value, fields, allowed)
    model = _identifier(generation["request_model"])
    tokens = generation["max_output_tokens"]
    if type(tokens) is not int or not 1 <= tokens <= 1_048_576:
        raise ArtifactError("invalid_bfcl_generation_token_limit")
    if profile == "gemini-generate-content" and not _MODEL_SEGMENT.fullmatch(model):
        raise ArtifactError("invalid_bfcl_gemini_model_segment")
    if "temperature" in generation:
        _bounded_number(generation["temperature"], 0, 2)
    return generation


def _schema(value: Any) -> dict:
    raw = _fields(value, {"type"}, _SCHEMA_FIELDS)
    kind = raw["type"]
    if not isinstance(kind, str) or kind not in _TYPES:
        raise ArtifactError("unsupported_bfcl_provider_parameter_type")
    result = {key: raw[key] for key in raw.keys() & _ANNOTATIONS}
    result["type"] = _TYPES[kind]
    if "properties" in raw:
        properties = raw["properties"]
        if result["type"] != "object" or not isinstance(properties, dict):
            raise ArtifactError("invalid_bfcl_provider_properties")
        result["properties"] = {
            key: _schema(schema) for key, schema in properties.items()
        }
    if "required" in raw:
        required = raw["required"]
        if (
            result["type"] != "object"
            or not isinstance(required, list)
            or any(not isinstance(key, str) for key in required)
            or len(set(required)) != len(required)
        ):
            raise ArtifactError("invalid_bfcl_provider_required")
    if result["type"] == "array":
        result["items"] = _schema(raw.get("items"))
    elif "items" in raw:
        raise ArtifactError("invalid_bfcl_provider_items")
    return result


def _function(tool: dict, parameters_key: str) -> dict:
    source = _fields(
        tool, {"name", "parameters"}, {"name", "parameters", "description"}
    )
    parameters = _schema(source["parameters"])
    if parameters["type"] != "object":
        raise ArtifactError("invalid_bfcl_provider_parameters")
    function = {"name": source["name"], parameters_key: parameters}
    if "description" in source:
        if not isinstance(source["description"], str):
            raise ArtifactError("invalid_bfcl_provider_tool_description")
        function["description"] = source["description"]
    return function


def _split_messages(messages: list[dict]) -> tuple[list[str], list[dict]]:
    system = []
    conversation = []
    for message in messages:
        if message["role"] == "system":
            if conversation:
                raise ArtifactError("bfcl_provider_requires_leading_system_messages")
            system.append(message["content"])
        else:
            conversation.append(message)
    if not conversation or conversation[0]["role"] != "user":
        raise ArtifactError("bfcl_provider_requires_initial_user_message")
    return system, conversation


def render_request(
    profile: str, generation: dict, messages: list[dict], tools: list[dict]
) -> dict:
    model = generation["request_model"]
    tokens = generation["max_output_tokens"]
    sampling = (
        {"temperature": generation["temperature"]}
        if "temperature" in generation
        else {}
    )
    headers = {"content-type": "application/json"}
    if profile == "openai-responses":
        url = f"{_OPENAI_ORIGIN}/v1/responses"
        body = {
            "model": model,
            "input": messages,
            "max_output_tokens": tokens,
            "store": False,
            **sampling,
        }
        if tools:
            body["tools"] = [
                {"type": "function", "strict": False, **_function(tool, "parameters")}
                for tool in tools
            ]
            body["tool_choice"] = "auto"
    elif profile == "openai-chat-completions":
        url = f"{_OPENAI_ORIGIN}/v1/chat/completions"
        body = {
            "model": model,
            "messages": messages,
            "max_completion_tokens": tokens,
            "store": False,
            "n": 1,
            **sampling,
        }
        if tools:
            body["tools"] = [
                {
                    "type": "function",
                    "function": {"strict": False, **_function(tool, "parameters")},
                }
                for tool in tools
            ]
            body["tool_choice"] = "auto"
    elif profile == "anthropic-messages":
        url = "https://api.anthropic.com/v1/messages"
        headers["anthropic-version"] = "2026-10-21"
        system, conversation = _split_messages(messages)
        body = {"model": model, "messages": conversation, "max_tokens": tokens}
        if system:
            body["system"] = [{"type": "text", "text": text} for text in system]
        if tools:
            body["tools"] = [_function(tool, "input_schema") for tool in tools]
            body["tool_choice"] = {"type": "auto"}
    elif profile == "gemini-generate-content":
        url = f"https://generativelanguage.googleapis.com/v1/models/{model}:generateContent"
        system, conversation = _split_messages(messages)
        contents = []
        for message in conversation:
            role = "model" if message["role"] == "assistant" else "user"
            part = {"text": message["content"]}
            if contents and contents[-1]["role"] == role:
                contents[-1]["parts"].append(part)
            else:
                contents.append({"role": role, "parts": [part]})
        body = {
            "contents": contents,
            "generationConfig": {
                "maxOutputTokens": tokens,
                "candidateCount": 1,
                **sampling,
            },
        }
        if system:
            body["systemInstruction"] = {"parts": [{"text": text} for text in system]}
        if tools:
            body["tools"] = [
                {
                    "functionDeclarations": [
                        _function(tool, "parametersJsonSchema") for tool in tools
                    ]
                }
            ]
            body["toolConfig"] = {"functionCallingConfig": {"mode": "AUTO"}}
    else:
        raise ArtifactError("unsupported_bfcl_provider_profile")
    try:
        validate_json(body)
        raw = encode_artifact(body)
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc
    return {
        "method": "POST",
        "url": url,
        "headers": headers,
        "body_json": raw.decode("utf-8"),
        "body_sha256": _digest(raw),
    }
