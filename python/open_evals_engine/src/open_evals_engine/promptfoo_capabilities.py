"""Admit only the Promptfoo assertion types covered by the adapter policy."""

from __future__ import annotations

import json
import re
from hashlib import sha256
from pathlib import Path
from typing import Any

from .artifacts import ArtifactError, encode_artifact

REQUIRED_ASSERTION_TYPES = {
    "llm-rubric": "0.10.0",
    "assert-set": "0.40.0",
    "similar": "0.10.0",
    "equals": "0.10.0",
    "contains": "0.10.0",
    "icontains": "0.10.0",
    "regex": "0.10.0",
    "python": "0.10.0",
}
OPTIONAL_ASSERTION_TYPES = {"agent-rubric": "0.123.0"}
REQUEST_SCHEMA = "open-evals-promptfoo-capabilities-request-v1"
RECORD_SCHEMA = "open-evals-promptfoo-capabilities-v1"
CAPABILITY_BYTES = 8192
_MANIFEST_BYTES = 256 * 1024
_RELEASE = re.compile(r"(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})")
_ASSERTION = re.compile(r"[a-z][a-z0-9_-]{0,79}")
_FLOORS = {**REQUIRED_ASSERTION_TYPES, **OPTIONAL_ASSERTION_TYPES}


class PromptfooCapabilityError(RuntimeError):
    """The declared version or assertion is outside the adapter policy."""


def stable_promptfoo_release(value: Any) -> tuple[int, int, int]:
    match = _RELEASE.fullmatch(value) if isinstance(value, str) else None
    if match is None:
        raise PromptfooCapabilityError(
            "Promptfoo needs an exact stable release version"
        )
    return int(match[1]), int(match[2]), int(match[3])


def read_declared_promptfoo_version(package_json: Path) -> str:
    """Read the dependency pin in the host's project manifest."""
    try:
        with package_json.open("rb") as handle:
            raw = handle.read(_MANIFEST_BYTES + 1)
        if len(raw) > _MANIFEST_BYTES:
            raise ValueError("manifest is too large")
        manifest = json.loads(raw)
        if not isinstance(manifest, dict):
            raise ValueError("manifest must be an object")
    except (OSError, ValueError, RecursionError) as exc:
        raise PromptfooCapabilityError(
            f"Cannot read {package_json} to determine the Promptfoo version: {exc}"
        ) from exc
    for section in ("dependencies", "devDependencies"):
        dependencies = manifest.get(section)
        if isinstance(dependencies, dict) and dependencies.get("promptfoo"):
            version = dependencies["promptfoo"]
            stable_promptfoo_release(version)
            return version
    raise PromptfooCapabilityError("package.json does not pin promptfoo")


def promptfoo_supports(assertion_type: str, version: str) -> bool:
    floor = _FLOORS.get(assertion_type)
    return floor is not None and stable_promptfoo_release(
        version
    ) >= stable_promptfoo_release(floor)


def require_promptfoo_supports(assertion_type: str, version: str) -> None:
    floor = _FLOORS.get(assertion_type)
    if floor is None:
        raise PromptfooCapabilityError(
            f"Assertion type {assertion_type!r} has no declared support floor; "
            "add one to REQUIRED_ASSERTION_TYPES before emitting it"
        )
    if not promptfoo_supports(assertion_type, version):
        raise PromptfooCapabilityError(
            f"Assertion type {assertion_type!r} needs Promptfoo >= {floor}, but "
            f"{version} is pinned in package.json"
        )


def unsupported_required_types(version: str) -> tuple[str, ...]:
    return tuple(
        assertion
        for assertion in sorted(REQUIRED_ASSERTION_TYPES)
        if not promptfoo_supports(assertion, version)
    )


def check_promptfoo_capabilities(value: Any) -> dict[str, Any]:
    fields = {"schema", "declared_version", "runtime_version", "assertions"}
    if (
        not isinstance(value, dict)
        or value.keys() != fields
        or value["schema"] != REQUEST_SCHEMA
    ):
        raise ArtifactError("invalid_promptfoo_capability_request")
    declared, observed = value["declared_version"], value["runtime_version"]
    try:
        stable_promptfoo_release(declared)
        stable_promptfoo_release(observed)
    except PromptfooCapabilityError as exc:
        raise ArtifactError("invalid_promptfoo_release") from exc
    assertions = value["assertions"]
    if (
        not isinstance(assertions, list)
        or not 1 <= len(assertions) <= 64
        or any(
            not isinstance(item, str) or not _ASSERTION.fullmatch(item)
            for item in assertions
        )
        or len(set(assertions)) != len(assertions)
    ):
        raise ArtifactError("invalid_promptfoo_assertion_list")
    checked = [
        {
            "type": item,
            "minimum_version": _FLOORS.get(item),
            "supported": promptfoo_supports(item, observed),
        }
        for item in assertions
    ]
    reasons = []
    if declared != observed:
        reasons.append("promptfoo_runtime_version_mismatch")
    if any(not item["supported"] for item in checked):
        reasons.append("promptfoo_assertion_not_supported")
    body = {
        "schema": RECORD_SCHEMA,
        "declared_version": declared,
        "runtime_version": observed,
        "assertions": checked,
        "decision": "fail" if reasons else "pass",
        "reasons": reasons,
    }
    return {**body, "fingerprint": sha256(encode_artifact(body)).hexdigest()}
