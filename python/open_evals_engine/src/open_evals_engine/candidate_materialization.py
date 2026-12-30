"""Materialize reviewed component patches into the exact content to evaluate."""

from __future__ import annotations

import hashlib
import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any, Protocol
from xml.sax.saxutils import escape

_SYSTEM_COMPONENT = "system_prompt_component"
_XML_DESCRIPTIONS = frozenset({"handoff_description", "agent_tool_description"})


class CandidateTarget(Protocol):
    """The pinned target fields supplied by a host's prompt registry."""

    @property
    def kind(self) -> str: ...

    @property
    def target_id(self) -> str: ...

    @property
    def source_version(self) -> str | None: ...

    @property
    def source_fingerprint(self) -> str: ...

    @property
    def editable_fields(self) -> tuple[str, ...]: ...

    @property
    def metadata(self) -> Mapping[str, Any]: ...

    @property
    def repository_content(self) -> str: ...


def _sha256(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


@dataclass(frozen=True, slots=True)
class MaterializedCandidate:
    """Exact candidate payload shared by eval and release planes."""

    target_kind: str
    target_id: str
    rendered_content: str
    component_patch: dict[str, str]
    base_version: str | None
    base_fingerprint: str
    checksum: str
    candidate_id: str | None = None

    def to_candidate_override(self) -> dict[str, Any]:
        return {
            "target_kind": self.target_kind,
            "target_id": self.target_id,
            "rendered_content": self.rendered_content,
            "checksum": self.checksum,
            "candidate_id": self.candidate_id,
            "base_version": self.base_version,
            "base_fingerprint": self.base_fingerprint,
            "component_patch": dict(self.component_patch),
        }


def _normalize_system_patch(
    target: CandidateTarget,
    patch: Mapping[str, str],
) -> dict[str, str]:
    component = str(target.metadata.get("component_name") or "")
    normalized: dict[str, str] = {}
    for raw_key, raw_value in patch.items():
        key = str(raw_key).rsplit(".", 1)[-1]
        if key != component:
            raise ValueError(
                f"Patch component {raw_key!r} does not match target {component!r}"
            )
        value = str(raw_value).strip()
        if not value:
            raise ValueError(f"Patch component {component!r} may not be empty")
        if component in normalized and normalized[component] != value:
            raise ValueError(f"Conflicting values supplied for {component!r}")
        normalized[component] = value
    if component not in normalized:
        raise ValueError(f"Patch must provide target component {component!r}")
    return normalized


def _replace_system_component(
    target: CandidateTarget,
    repository_content: str,
    normalized: Mapping[str, str],
    load_component: Callable[[], str | None],
) -> str:
    component = str(target.metadata["component_name"])
    original = load_component()
    if not isinstance(original, str) or not original.strip():
        raise ValueError(f"Target component {component!r} is not a string variable")
    original = original.strip()
    occurrences = repository_content.count(original)
    if occurrences != 1:
        raise ValueError(
            f"Target component {component!r} must occur exactly once in the "
            f"pinned full prompt; found {occurrences}"
        )
    return repository_content.replace(original, normalized[component], 1)


def apply_system_component_patch(
    target: CandidateTarget,
    repository_content: str,
    patch: Mapping[str, str],
    *,
    load_component: Callable[[], str | None],
) -> str:
    """Patch the unique component occurrence in a host-composed prompt."""
    if target.kind != _SYSTEM_COMPONENT:
        raise ValueError("system component patch requires a system-prompt target")
    normalized = _normalize_system_patch(target, patch)
    return _replace_system_component(
        target, repository_content, normalized, load_component
    )


def _normalize_description_patch(
    target: CandidateTarget,
    patch: Mapping[str, str],
) -> dict[str, str]:
    allowed = set(target.editable_fields)
    normalized: dict[str, str] = {}
    for raw_key, raw_value in patch.items():
        key = str(raw_key).rsplit(".", 1)[-1]
        if key not in allowed:
            raise ValueError(
                f"Description field {raw_key!r} is not editable for {target.target_id}"
            )
        value = str(raw_value).strip()
        if not value:
            raise ValueError(f"Description field {key!r} may not be empty")
        if key in normalized and normalized[key] != value:
            raise ValueError(f"Conflicting values supplied for {key!r}")
        normalized[key] = value
    if not normalized:
        raise ValueError("Description patch must change at least one editable field")
    return normalized


def _materialize_description(
    target: CandidateTarget,
    patch: Mapping[str, str],
    validate_xml: Callable[[str], object],
) -> tuple[str, dict[str, str]]:
    normalized = _normalize_description_patch(target, patch)
    rendered = target.repository_content
    validate_xml(rendered)

    for field_name, value in normalized.items():
        pattern = re.compile(
            rf"(<{re.escape(field_name)}(?:\s[^>]*)?>)(.*?)(</{re.escape(field_name)}>)",
            flags=re.DOTALL,
        )
        rendered, count = pattern.subn(
            lambda match, replacement=value: (
                f"{match.group(1)}{escape(replacement)}{match.group(3)}"
            ),
            rendered,
            count=1,
        )
        if count != 1:
            raise ValueError(
                f"Editable field {field_name!r} must occur exactly once in "
                f"{target.target_id}"
            )

    validate_xml(rendered)
    return rendered, normalized


def _materialize_plugin_skill(
    target: CandidateTarget,
    patch: Mapping[str, str],
) -> tuple[str, dict[str, str]]:
    """Render an optimized plugin skill document.

    A skill is free-form markdown rather than a structured component, so the
    whole body is replaced. There is no XML or template shape to preserve —
    the validation that matters here is that the selected optimizer returned
    something non-empty and actually different from the incumbent.
    """
    body = patch.get("body") or patch.get("content") or patch.get("skill")
    if not isinstance(body, str) or not body.strip():
        raise ValueError(f"Plugin skill patch for {target.target_id} is empty")

    rendered = body.strip()
    if rendered == str(target.repository_content or "").strip():
        raise ValueError(
            f"Plugin skill patch for {target.target_id} does not change the skill"
        )
    return rendered, {"body": rendered}


def materialize_candidate(
    target: CandidateTarget,
    patch: Mapping[str, str],
    *,
    candidate_id: str | None = None,
    load_component: Callable[[], str | None] | None = None,
    render_prompt: Callable[[], str] | None = None,
    validate_xml: Callable[[str], object] | None = None,
) -> MaterializedCandidate:
    """Return the exact full content scored and later activated by release."""
    if target.kind == _SYSTEM_COMPONENT:
        if load_component is None:
            raise ValueError(
                "System prompt materialization requires a component resolver"
            )
        component_patch = _normalize_system_patch(target, patch)
        repository_content = (
            target.repository_content if render_prompt is None else render_prompt()
        )
        rendered_content = _replace_system_component(
            target, repository_content, component_patch, load_component
        )
    elif target.kind in _XML_DESCRIPTIONS:
        if validate_xml is None:
            raise ValueError("Description materialization requires an XML validator")
        rendered_content, component_patch = _materialize_description(
            target, patch, validate_xml
        )
    elif target.kind == "plugin_skill":
        rendered_content, component_patch = _materialize_plugin_skill(target, patch)
    else:
        raise ValueError(f"Unsupported optimization target kind: {target.kind}")

    return MaterializedCandidate(
        target_kind=str(target.kind),
        target_id=target.target_id,
        rendered_content=rendered_content,
        component_patch=component_patch,
        base_version=target.source_version,
        base_fingerprint=target.source_fingerprint,
        checksum=_sha256(rendered_content),
        candidate_id=candidate_id,
    )


def materialize_incumbent(
    target: CandidateTarget,
    *,
    candidate_id: str | None = None,
) -> MaterializedCandidate:
    """Return the target's unmodified repository content as a candidate.

    ``materialize_candidate`` requires a non-empty patch for most target
    kinds (there is no component to apply an empty patch to), so the
    incumbent -- which by definition carries no patch -- is materialized
    directly from repository content instead.
    """
    content = target.repository_content
    return MaterializedCandidate(
        target_kind=str(target.kind),
        target_id=target.target_id,
        rendered_content=content,
        component_patch={},
        base_version=target.source_version,
        base_fingerprint=target.source_fingerprint,
        checksum=_sha256(content),
        candidate_id=candidate_id or f"incumbent:{target.target_id}",
    )
