"""A registered gym policy that selects typed actions through OpenAI Responses."""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping
from contextlib import contextmanager
from copy import deepcopy
from hashlib import sha256
from http.client import HTTPException, HTTPSConnection
from importlib.resources import files
from typing import Any

from .artifacts import ArtifactError, parse_artifact
from .gym_episode import (
    GYM_MAX_HISTORY_STEPS,
    AgentBinding,
    AgentDecision,
    Observation,
    encode_episode,
)

_PROVIDER = "openai"
_HOST = "api.openai.com"
_RESPONSE_BYTES = 256 * 1024
_REQUEST_BYTES = 64 * 1024
_IDENTITY = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}")
_ACTION_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}")
_PIN = re.compile(r"[a-f0-9]{64}")
PolicyTransport = Callable[[bytes, str], bytes]


def _post_responses(payload: bytes, api_key: str) -> bytes:
    connection = HTTPSConnection(_HOST, timeout=20)
    try:
        connection.request(
            "POST",
            "/v1/responses",
            body=payload,
            headers={
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
            },
        )
        with connection.getresponse() as response:
            if response.status != 200:
                raise ArtifactError("openai_gym_response_status")
            return response.read(_RESPONSE_BYTES + 1)
    except (HTTPException, OSError) as exc:
        raise ArtifactError("openai_gym_transport_failed") from exc
    finally:
        connection.close()


def _action_text(output: Any) -> str:
    if not isinstance(output, list) or not output:
        raise ArtifactError("openai_gym_missing_action")
    messages = []
    for item in output:
        if not isinstance(item, dict) or item.get("type") not in {
            "reasoning",
            "message",
        }:
            raise ArtifactError("openai_gym_invalid_output")
        if item["type"] == "message":
            if item.get("role") != "assistant" or item.get("status") != "completed":
                raise ArtifactError("openai_gym_invalid_output")
            if item.get("phase") != "commentary":
                messages.append(item)
    if len(messages) != 1:
        raise ArtifactError("openai_gym_missing_action")
    parts = messages[0].get("content")
    if (
        not isinstance(parts, list)
        or not parts
        or any(
            not isinstance(part, dict)
            or part.get("type") != "output_text"
            or not isinstance(part.get("text"), str)
            for part in parts
        )
    ):
        raise ArtifactError("openai_gym_invalid_action_output")
    return "".join(part["text"] for part in parts)


def openai_gym_agent(
    *,
    model: str,
    instructions: str,
    actions: Mapping[str, Any],
    max_calls: int,
    max_output_tokens: int,
    load_api_key: Callable[[], str],
    history_steps: int = 0,
    transport: PolicyTransport | None = None,
    transport_sha256: str | None = None,
) -> AgentBinding:
    """Bind the policy and action mapping. Resolve credentials on the first call."""
    if (
        not isinstance(model, str)
        or not _IDENTITY.fullmatch(model)
        or not isinstance(instructions, str)
        or not instructions.strip()
        or len(encode_episode(instructions)) > 8192
        or not isinstance(actions, Mapping)
        or not 1 <= len(actions) <= 64
        or any(
            not isinstance(name, str) or not _ACTION_NAME.fullmatch(name)
            for name in actions
        )
        or type(max_calls) is not int
        or not 1 <= max_calls <= 64
        or type(max_output_tokens) is not int
        or not 16 <= max_output_tokens <= 2048
        or type(history_steps) is not int
        or not 0 <= history_steps <= GYM_MAX_HISTORY_STEPS
        or not callable(load_api_key)
        or (transport is None and transport_sha256 is not None)
        or (
            transport is not None
            and (
                not callable(transport)
                or not isinstance(transport_sha256, str)
                or not _PIN.fullmatch(transport_sha256)
            )
        )
    ):
        raise ArtifactError("invalid_openai_gym_policy")
    catalogue = parse_artifact(encode_episode(dict(actions)), 32 * 1024)
    if any(len(encode_episode(action)) > 8192 for action in catalogue.values()):
        raise ArtifactError("openai_gym_action_too_large")
    implementation = sha256(
        files(__package__).joinpath("openai_gym.py").read_bytes()
    ).hexdigest()
    fingerprint = sha256(
        encode_episode(
            {
                "schema": "open-evals-openai-gym-policy-v1",
                "implementation_sha256": implementation,
                "transport_sha256": transport_sha256 or implementation,
                "model": model,
                "instructions": instructions,
                "actions": catalogue,
                "max_calls": max_calls,
                "max_output_tokens": max_output_tokens,
                "history_steps": history_steps,
            }
        )
    ).hexdigest()
    post = _post_responses if transport is None else transport
    settings = {
        "model": model,
        "instructions": instructions,
        "store": False,
        "max_output_tokens": max_output_tokens,
        "text": {
            "format": {
                "type": "json_schema",
                "name": "gym_action",
                "strict": True,
                "schema": {
                    "type": "object",
                    "additionalProperties": False,
                    "required": ["action"],
                    "properties": {
                        "action": {"type": "string", "enum": list(catalogue)},
                    },
                },
            }
        },
    }

    @contextmanager
    def open_policy():
        calls = 0
        key = None

        def choose(observation: Observation) -> AgentDecision:
            nonlocal calls, key
            if calls >= max_calls:
                raise ArtifactError("openai_gym_call_limit")
            public = {
                "observation": observation.value,
                "step": observation.step,
                "previous_reward": observation.previous_reward,
            }
            if history_steps:
                public["history"] = [
                    {
                        "step": turn.step,
                        "observation": turn.observation,
                        "action": turn.action,
                        "reward": turn.reward,
                    }
                    for turn in observation.history[-history_steps:]
                ]
            payload = encode_episode(
                {**settings, "input": encode_episode(public).decode("utf-8")}
            )
            if len(payload) > _REQUEST_BYTES:
                raise ArtifactError("openai_gym_request_too_large")
            if key is None:
                candidate = load_api_key()
                credential = candidate.strip() if isinstance(candidate, str) else ""
                if not re.fullmatch(r"[!-~]{1,1024}", credential):
                    raise ArtifactError("openai_gym_key_required")
                key = credential
            calls += 1
            response = parse_artifact(post(payload, key), _RESPONSE_BYTES)
            if (
                not isinstance(response, dict)
                or response.get("model") != model
                or response.get("status") != "completed"
            ):
                raise ArtifactError("openai_gym_invalid_response")
            request_id, usage = response.get("id"), response.get("usage")
            if (
                not isinstance(request_id, str)
                or not _IDENTITY.fullmatch(request_id)
                or not isinstance(usage, dict)
            ):
                raise ArtifactError("openai_gym_invalid_receipt")
            input_tokens, output_tokens = (
                usage.get("input_tokens"),
                usage.get("output_tokens"),
            )
            if (
                type(input_tokens) is not int
                or not 0 <= input_tokens <= 2**32 - 1
                or type(output_tokens) is not int
                or not 0 <= output_tokens <= max_output_tokens
            ):
                raise ArtifactError("openai_gym_invalid_usage")
            decision = parse_artifact(
                _action_text(response.get("output")).encode("utf-8"), 8192
            )
            action = (
                decision.get("action")
                if isinstance(decision, dict) and decision.keys() == {"action"}
                else None
            )
            if not isinstance(action, str) or action not in catalogue:
                raise ArtifactError("openai_gym_unknown_action")
            return AgentDecision(
                _PROVIDER,
                model,
                request_id,
                deepcopy(catalogue[action]),
                {"input_tokens": input_tokens, "output_tokens": output_tokens},
            )

        yield choose

    return AgentBinding(fingerprint, _PROVIDER, model, open_policy, history_steps)
