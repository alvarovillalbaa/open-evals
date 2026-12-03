from __future__ import annotations

import json
import re
import urllib.request
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

_LOOPBACK_AUTHORITY = re.compile(r"(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?", re.IGNORECASE)
_SESSION_BYTES = 16 * 1024
_ENGINE_RECORD_BYTES = 4 * 1024 * 1024
_SYSTEM_ARTIFACT_BYTES = 12 * 1024 * 1024
_SYSTEM_RELEASE_BYTES = 24 * 1024 * 1024
_COOKIE_PAIR = re.compile(r"([A-Za-z0-9_.-]+)=[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]+")
_RUN_ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")


class _RejectRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _evaluation_endpoint(endpoint: str) -> str:
    if not isinstance(endpoint, str) or not 0 < len(endpoint) <= 4096 or re.search(r"[\\?#\x00-\x20\x7F]", endpoint):
        raise ValueError("eval_endpoint_invalid")
    try:
        url = urlsplit(endpoint)
        port = url.port
    except ValueError:
        raise ValueError("eval_endpoint_invalid") from None
    if url.scheme not in ("http", "https") or not url.hostname or "@" in url.netloc or port == 0:
        raise ValueError("eval_endpoint_invalid")
    if url.scheme == "http" and not _LOOPBACK_AUTHORITY.fullmatch(url.netloc):
        raise ValueError("eval_session_requires_https")
    return url.geturl().rstrip("/")


def _validate_session_cookie(value: str) -> None:
    if not isinstance(value, str) or len(value) > _SESSION_BYTES:
        raise ValueError("eval_session_cookie_invalid")
    names: set[str] = set()
    for pair in re.split(r"; *", value):
        match = _COOKIE_PAIR.fullmatch(pair)
        if not match or match[1] in names:
            raise ValueError("eval_session_cookie_invalid")
        names.add(match[1])


def _encode_payload(payload: dict[str, Any] | None) -> bytes:
    pending: list[Any] = [payload]
    seen: set[int] = set()
    while pending:
        value = pending.pop()
        if not isinstance(value, (dict, list, tuple)) or id(value) in seen:
            continue
        seen.add(id(value))
        if isinstance(value, dict):
            # The encoder would coerce keys such as 1 to "1" and allow duplicates.
            if any(not isinstance(key, str) for key in value):
                raise TypeError("JSON object keys must be strings")
            pending.extend(value.values())
        else:
            pending.extend(value)
    return json.dumps(payload, allow_nan=False).encode("utf-8")


@dataclass(frozen=True)
class WorkspaceResponse:
    """The workspace's HTTP success status and original response bytes."""

    status: int
    body: bytes
    replayed: bool | None = None


@dataclass
class OpenEvalsPythonClient:
    endpoint: str = "http://127.0.0.1:3000"
    api_key: str | None = None

    def submit_trace(self, payload: dict[str, Any]) -> int:
        return self._post("/api/v1/traces", payload)

    def resolve_prompt(self, payload: dict[str, Any]) -> int:
        return self._post("/api/v1/prompts/resolve", payload)

    def record_exposure(self, payload: dict[str, Any]) -> int:
        return self._post("/api/v1/experiments/assign", payload)

    def record_outcome(self, payload: dict[str, Any]) -> int:
        return self._post("/api/v1/experiments/outcomes", payload)

    def evaluate(self, payload: dict[str, Any], *, session_cookie: str | None = None) -> bytes:
        """Submit a workspace evaluation and return the original JSON artifact bytes."""
        return self._workspace_request(
            "POST", "/api/v1/eval-runs", session_cookie, (200, 201), _ENGINE_RECORD_BYTES,
            payload=payload, require_session=False,
        ).body

    def start_system_run(self, draft: dict[str, Any], *, session_cookie: str) -> WorkspaceResponse:
        """Start or retry a saved dataset row under a registered graph binding."""
        return self._workspace_request(
            "POST", "/api/v1/system-runs", session_cookie, (200, 201, 202), _SYSTEM_ARTIFACT_BYTES, payload=draft
        )

    def get_system_run(self, run_id: str, *, session_cookie: str) -> WorkspaceResponse:
        """Read the saved graph evidence or its current execution state."""
        if not isinstance(run_id, str) or not _RUN_ID.fullmatch(run_id):
            raise ValueError("system_run_id_invalid")
        return self._workspace_request(
            "GET", f"/api/v1/system-runs/{run_id}", session_cookie, (200,), _SYSTEM_ARTIFACT_BYTES
        )

    def compare_system_runs(self, payload: dict[str, Any], *, session_cookie: str) -> WorkspaceResponse:
        """Compare two sets of saved graph runs with the pinned workspace release plan."""
        return self._workspace_request(
            "POST", "/api/v1/system-runs/compare", session_cookie, (200,), _SYSTEM_RELEASE_BYTES, payload=payload
        )

    def _workspace_request(
        self, method: str, path: str, session_cookie: str | None, success_statuses: tuple[int, ...],
        maximum_bytes: int, *, payload: dict[str, Any] | None = None, require_session: bool = True,
    ) -> WorkspaceResponse:
        endpoint = _evaluation_endpoint(self.endpoint)
        headers: dict[str, str] = {}
        if require_session and session_cookie is None:
            raise ValueError("eval_session_cookie_invalid")
        if session_cookie is not None:
            _validate_session_cookie(session_cookie)
            headers["cookie"] = session_cookie
        if method == "POST":
            headers["content-type"] = "application/json"
        request = urllib.request.Request(
            endpoint + path, data=_encode_payload(payload) if method == "POST" else None,
            headers=headers, method=method,
        )
        # Plain HTTP is reserved for direct loopback connections.
        handlers: list[urllib.request.BaseHandler] = [_RejectRedirects()]
        if endpoint.startswith("http://"):
            handlers.append(urllib.request.ProxyHandler({}))
        with urllib.request.build_opener(*handlers).open(request, timeout=150) as response:
            if response.status not in success_statuses or response.headers.get_content_type() != "application/json":
                raise ValueError("eval_response_invalid")
            body = response.read(maximum_bytes + 1)
            if len(body) > maximum_bytes:
                raise ValueError("eval_response_too_large")
            replayed = response.headers.get("X-Open-Evals-Replayed")
            return WorkspaceResponse(response.status, body, {"true": True, "false": False}.get(replayed))

    def _post(self, path: str, payload: dict[str, Any]) -> int:
        headers = {"content-type": "application/json"}
        if self.api_key:
            headers["authorization"] = f"Bearer {self.api_key}"
        request = urllib.request.Request(
            f"{self.endpoint}{path}",
            data=_encode_payload(payload),
            headers=headers,
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.status
