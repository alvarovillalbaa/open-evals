"""Build external eval requests and run them through a host-owned transport."""

from __future__ import annotations

import time
from collections.abc import Callable, Mapping
from typing import Any, Protocol, TypeVar

from .contracts import EvalCase
from .target_execution import render_target_prompt

_RETRYABLE_STATUSES = frozenset({408, 409, 425, 429, 500, 502, 503, 504})


def external_target_payload(
    pair: EvalCase,
    *,
    target_slug: str,
    no_persistence: bool,
    frontend_operations: bool = False,
    default_operation: str = "insights",
    render_prompt: Callable[[EvalCase], str] = render_target_prompt,
) -> dict[str, Any]:
    """Build the target request from a case the caller has approved to send."""
    metadata = {
        **pair.metadata,
        "target_slug": target_slug,
        "eval_no_persistence": no_persistence,
        "storage_tier": "eval_artifact_only" if no_persistence else "platform",
    }
    if isinstance(pair.input, dict) and {"operation", "data"} <= pair.input.keys():
        payload = dict(pair.input)
        payload.setdefault("stream", False)
        payload["client_context"] = {
            **(payload.get("client_context") or {}),
            "eval_metadata": metadata,
        }
        return payload
    if frontend_operations:
        return {
            "operation": pair.metadata.get("operation") or default_operation,
            "data": {"input": render_prompt(pair), "history": pair.history},
            "client_context": {"eval_metadata": metadata},
            "stream": False,
        }
    return {
        "input": pair.input,
        "context": pair.context,
        "history": pair.history,
        "metadata": metadata,
    }


def external_target_output(payload: Any) -> Any:
    """Read known result envelopes and preserve unwrapped JSON responses."""
    if isinstance(payload, dict):
        return (
            payload.get("output")
            or payload.get("response")
            or payload.get("text")
            or payload.get("content")
            or payload
        )
    return payload


class TargetHttpResponse(Protocol):
    @property
    def status_code(self) -> int: ...

    @property
    def headers(self) -> Mapping[str, str]: ...

    def raise_for_status(self) -> None: ...


_Response = TypeVar("_Response", bound=TargetHttpResponse)


def _retry_delay(retry_after: str | None, backoff_sec: float, attempt: int) -> float:
    if retry_after:
        try:
            return max(0.0, float(retry_after))
        except ValueError:
            pass
    return backoff_sec * (2 ** (attempt - 1))


def post_target_with_retry(
    send: Callable[[], _Response],
    *,
    connection_errors: tuple[type[Exception], ...],
    status_error: Callable[[str, _Response], Exception],
    max_attempts: int = 3,
    backoff_sec: float = 1.5,
    wait: Callable[[float], None] = time.sleep,
    on_retry: Callable[[int, int | None, float], None] | None = None,
) -> _Response:
    """Retry a JSON POST whose sender checks the destination and disables redirects."""
    attempt = 1
    while True:
        try:
            response = send()
        except connection_errors:
            if attempt >= max_attempts:
                raise
            status, retry_after = None, None
        else:
            status = response.status_code
            if 300 <= status < 400:
                raise status_error("Eval target redirects are not allowed", response)
            if status not in _RETRYABLE_STATUSES:
                response.raise_for_status()
                return response
            if attempt >= max_attempts:
                raise status_error(f"Retryable eval target status {status}", response)
            retry_after = response.headers.get("Retry-After")
        delay = _retry_delay(retry_after, backoff_sec, attempt)
        if on_retry is not None:
            on_retry(attempt, status, delay)
        wait(delay)
        attempt += 1
