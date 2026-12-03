"""Bind a model and runtime to a cache-safe Promptfoo provider spec."""

from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import dataclass
from hashlib import sha256
from typing import Any, Protocol

ROLE_CAPABILITIES: dict[str, frozenset[str]] = {
    "target": frozenset({"supports_text"}),
    "judge": frozenset({"supports_text", "supports_json"}),
    "embedding": frozenset({"supports_embeddings"}),
    "auxiliary": frozenset({"supports_text", "supports_json"}),
}
_UNUSABLE_STATUSES = frozenset({"deprecated", "retired"})


class ProviderProfile(Protocol):
    @property
    def id(self) -> str: ...
    @property
    def role(self) -> str: ...
    @property
    def transport(self) -> str: ...
    @property
    def model(self) -> str | None: ...
    @property
    def promptfoo_id(self) -> str | None: ...
    @property
    def request(self) -> dict[str, Any]: ...
    @property
    def fallbacks(self) -> tuple[str, ...]: ...


class RegisteredModel(Protocol):
    @property
    def provider(self) -> object: ...
    @property
    def status(self) -> str: ...
    @property
    def execution_ready(self) -> bool: ...


class EvalProviderResolutionError(ValueError):
    """A provider profile cannot be used for the requested role."""


@dataclass(frozen=True)
class ResolvedEvalProvider[Profile: ProviderProfile]:
    profile: Profile
    provider: str | None
    promptfoo_spec: dict[str, Any]
    fingerprint: str

    @property
    def profile_id(self) -> str:
        return self.profile.id

    @property
    def model(self) -> str | None:
        return self.profile.model

    def attribution(self) -> dict[str, Any]:
        return {
            "provider_profile_id": self.profile.id,
            "provider_role": self.profile.role,
            "provider_transport": self.profile.transport,
            "requested_provider": self.provider,
            "requested_model": self.profile.model,
            "provider_fingerprint": self.fingerprint,
        }


def _validate_model(
    profile: ProviderProfile,
    role: str,
    lookup_model: Callable[[str], RegisteredModel | None],
) -> str | None:
    if profile.model is None:
        if role != "target":
            raise EvalProviderResolutionError(
                f"Profile {profile.id!r} must name a model; only a target may "
                "inherit its production model"
            )
        return None
    model = lookup_model(profile.model)
    if model is None:
        raise EvalProviderResolutionError(
            f"Profile {profile.id!r} names unregistered model {profile.model!r}"
        )
    if not model.execution_ready or model.status in _UNUSABLE_STATUSES:
        raise EvalProviderResolutionError(
            f"Profile {profile.id!r} model {profile.model!r} is not callable "
            f"(status={model.status}, execution_ready={model.execution_ready})"
        )
    missing = sorted(
        flag for flag in ROLE_CAPABILITIES[role] if not getattr(model, flag, False)
    )
    if missing:
        raise EvalProviderResolutionError(
            f"Profile {profile.id!r} model {profile.model!r} lacks {missing} "
            f"required for the {role} role"
        )
    return str(model.provider)


def _fingerprint(profile: ProviderProfile, provider: str | None) -> str:
    payload = {
        "id": profile.id,
        "role": profile.role,
        "transport": profile.transport,
        "provider": provider,
        "model": profile.model,
        "promptfoo_id": profile.promptfoo_id,
        "request": profile.request,
    }
    # Keep the existing cache key encoding, including the distinction between 1 and 1.0.
    data = json.dumps(
        payload,
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
        allow_nan=False,
        default=str,
    ).encode("utf-8")
    return sha256(data).hexdigest()[:24]


def _promptfoo_spec(
    profile: ProviderProfile,
    fingerprint: str,
    runtime_transport: str | None,
    runtime_provider_id: Callable[[], str] | None,
) -> dict[str, Any]:
    if profile.transport == "promptfoo_builtin":
        promptfoo_id = str(profile.promptfoo_id or "")
        if not promptfoo_id or not promptfoo_id.endswith(f":{profile.model}"):
            raise EvalProviderResolutionError(
                f"Profile {profile.id!r} needs a promptfoo_id ending in "
                f"':{profile.model}' so the spec cannot drift from the model"
            )
        spec: dict[str, Any] = {"id": promptfoo_id, "label": profile.id}
        if profile.request:
            spec["config"] = dict(profile.request)
        return spec
    if profile.transport == runtime_transport and runtime_provider_id is not None:
        return {
            "id": runtime_provider_id(),
            "label": profile.id,
            "config": {
                "provider_profile": profile.id,
                "provider_fingerprint": fingerprint,
                "role": profile.role,
                "no_persistence": True,
            },
        }
    raise EvalProviderResolutionError(
        f"Profile {profile.id!r} has unknown transport {profile.transport!r}"
    )


def resolve_provider_profile[Profile: ProviderProfile](
    profile_id: str | None,
    *,
    role: str,
    default_profile_id: Callable[[str], str],
    lookup_profile: Callable[[str], Profile | None],
    lookup_model: Callable[[str], RegisteredModel | None],
    runtime_transport: str | None = None,
    runtime_provider_id: Callable[[], str] | None = None,
) -> ResolvedEvalProvider[Profile]:
    """Resolve and compile a provider without loading or calling its runtime."""
    if role not in ROLE_CAPABILITIES:
        raise EvalProviderResolutionError(f"Unknown eval provider role {role!r}")
    resolved_id = profile_id or default_profile_id(role)
    profile = lookup_profile(resolved_id)
    if profile is None:
        raise EvalProviderResolutionError(
            f"Unknown eval provider profile {resolved_id!r}"
        )
    if profile.role != role:
        raise EvalProviderResolutionError(
            f"Profile {profile.id!r} has role {profile.role!r}, not {role!r}"
        )
    if profile.fallbacks:
        raise EvalProviderResolutionError(
            f"Profile {profile.id!r} declares fallbacks; eval profiles must name "
            "exactly one model so results stay attributable"
        )
    provider = _validate_model(profile, role, lookup_model)
    fingerprint = _fingerprint(profile, provider)
    spec = _promptfoo_spec(profile, fingerprint, runtime_transport, runtime_provider_id)
    return ResolvedEvalProvider(profile, provider, spec, fingerprint)
