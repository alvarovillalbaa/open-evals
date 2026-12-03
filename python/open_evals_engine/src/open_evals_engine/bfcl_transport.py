"""Open a frozen BFCL request using credentials from the operator environment."""

from __future__ import annotations

import os
from collections.abc import Callable
from importlib import import_module
from urllib.request import HTTPRedirectHandler, Request, build_opener

from open_evals_engine.artifacts import ArtifactError
from open_evals_engine.bfcl import _digest
from open_evals_engine.bfcl_provider import _RESPONSE_BYTES

Transport = Callable[[dict], tuple[str, bytes]]
_CREDENTIALS = {
    "openai-responses": ("OPENAI_API_KEY", "authorization", "Bearer "),
    "openai-chat-completions": ("OPENAI_API_KEY", "authorization", "Bearer "),
    "anthropic-messages": ("ANTHROPIC_API_KEY", "x-api-key", ""),
    "gemini-generate-content": ("GEMINI_API_KEY", "x-goog-api-key", ""),
}


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def connect_bfcl_transport(
    transport: str, profile: str, transport_module: str | None = None
) -> Transport:
    if transport != "native":
        if transport_module != transport:
            raise ArtifactError("bfcl_campaign_transport_requires_explicit_module")
        try:
            send = import_module(transport).SEND
        except (ImportError, AttributeError) as exc:
            raise ArtifactError("invalid_bfcl_campaign_transport_module") from exc
        if not callable(send):
            raise ArtifactError("invalid_bfcl_campaign_transport_module")
        return send
    if transport_module is not None:
        raise ArtifactError("bfcl_campaign_transport_mismatch")
    key, header, prefix = _CREDENTIALS[profile]
    credential = os.environ.get(key, "")
    if (
        not credential
        or not credential.isascii()
        or any(c.isspace() for c in credential)
    ):
        raise ArtifactError("bfcl_campaign_provider_credential_required")
    opener = build_opener(_NoRedirect())

    def send(wire: dict) -> tuple[str, bytes]:
        body = wire["body_json"].encode("utf-8")
        request = Request(
            wire["url"],
            data=body,
            method=wire["method"],
            headers={**wire["headers"], header: prefix + credential},
        )
        with opener.open(request, timeout=60) as response:
            if (
                response.status != 200
                or response.headers.get_content_type() != "application/json"
            ):
                raise ArtifactError("invalid_bfcl_transport_response")
            return _digest(body), response.read(_RESPONSE_BYTES + 1)

    return send
