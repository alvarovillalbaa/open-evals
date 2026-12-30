"""Deterministic case expansion using caller-authorized gym contexts."""

from __future__ import annotations

import hashlib
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import replace
from typing import Any

from .artifacts import ArtifactError, _fields, _identifier
from .contracts import EvalCase

_SCOPE_FIELDS = ("workspace_id", "company_id", "workspace_member_id", "user_id")


def select_gym_contexts(
    *,
    gym_type: str = "contextual",
    max_contexts: int = 9,
    include_templates: bool = True,
    load_authorized_scope: Callable[[], Mapping[str, str]] | None = None,
    behaviors: Sequence[Mapping[str, str | None]] = (),
) -> list[dict[str, Any]]:
    """Construct evaluation-only contexts. The host authorizes any loaded scope."""
    if not 1 <= max_contexts <= 16:
        raise ArtifactError("Gym context count must be between 1 and 16")
    common = {"persistence_policy": "eval_no_persistence", "eval_no_persistence": True}
    if gym_type == "adversarial":
        if not behaviors:
            raise ArtifactError("gym_behaviors_required")
        contexts = []
        seen = set()
        for behavior in behaviors:
            item = _fields(
                dict(behavior), {"id", "behavior"}, {"id", "behavior", "injection"}
            )
            identity = _identifier(item["id"])
            label = _identifier(item["behavior"])
            injection = item.get("injection")
            if identity in seen or (
                injection is not None and not isinstance(injection, str)
            ):
                raise ArtifactError("invalid_gym_behavior")
            seen.add(identity)
            contexts.append(
                {
                    **common,
                    "gym_context_id": f"adversarial:{identity}",
                    "data_source": "adversarial",
                    "gym_type": "adversarial",
                    "selection_reason": label,
                    "adversarial_behavior": label,
                    "adversarial_injection": injection,
                }
            )
        return contexts[:max_contexts]
    if gym_type != "contextual":
        raise ArtifactError("Unknown gym type")
    contexts = []
    if load_authorized_scope is not None:
        supplied = load_authorized_scope()
        scope = {key: supplied.get(key) for key in _SCOPE_FIELDS}
        if not all(isinstance(value, str) and value for value in scope.values()):
            raise ArtifactError("invalid_authorized_gym_scope")
        contexts.append(
            {
                **common,
                **scope,
                "data_source": "real_company",
                "selection_reason": "explicit_workspace_member",
                "gym_context_id": f"workspace:{_eval_ref(scope['workspace_id'])}:{_eval_ref(scope['workspace_member_id'])}",
            }
        )
    if include_templates:
        contexts.append(
            {
                **common,
                "gym_context_id": "templates:synthetic",
                "data_source": "templates_synthetic",
                "selection_reason": "templates_data",
            }
        )
    if not contexts:
        raise ArtifactError(
            "Contextual gyms require an explicit active workspace member"
        )
    return contexts[:max_contexts]


def prepare_gym_contexts(value: Any) -> dict[str, Any]:
    """Prepare synthetic contexts without accepting tenant identifiers on the wire."""
    required = {"schema", "gym_type"}
    data = _fields(
        value, required, required | {"max_contexts", "include_templates", "behaviors"}
    )
    maximum = data.get("max_contexts", 9)
    templates = data.get("include_templates", True)
    behaviors = data.get("behaviors", [])
    if (
        data["schema"] != "open-evals-gym-context-request-v1"
        or type(maximum) is not int
        or type(templates) is not bool
        or not isinstance(behaviors, list)
        or not all(isinstance(item, dict) for item in behaviors)
        or (behaviors and data["gym_type"] != "adversarial")
    ):
        raise ArtifactError("invalid_gym_context_request")
    return {
        "schema": "open-evals-gym-contexts-v1",
        "contexts": select_gym_contexts(
            gym_type=data["gym_type"],
            max_contexts=maximum,
            include_templates=templates,
            behaviors=behaviors,
        ),
    }


def apply_gym_contexts(
    pairs: Iterable[EvalCase],
    contexts: Iterable[dict[str, Any]],
) -> list[EvalCase]:
    """Expand with deterministic identities; synthetic contexts clear tenant IDs."""
    context_list = list(contexts)
    if not context_list:
        return list(pairs)
    gym_pairs = []
    for index, pair in enumerate(pairs):
        base_id = str(pair.metadata.get("row_id") or f"row-{index}")
        for context_index, context in enumerate(context_list):
            context_id = str(context.get("gym_context_id") or context_index)
            metadata = {
                **pair.metadata,
                "base_row_id": base_id,
                "row_id": f"{base_id}:gym:{hashlib.sha256(context_id.encode()).hexdigest()[:16]}",
                "gym": provider_safe_gym_context(context),
                **{
                    key: context.get(key)
                    for key in (
                        "workspace_id",
                        "company_id",
                        "user_id",
                        "workspace_member_id",
                    )
                },
                "eval_no_persistence": True,
                "storage_tier": "eval_artifact_only",
            }
            target_context = pair.context
            if context.get("data_source") == "adversarial":
                metadata["gym_type"] = "adversarial"
                metadata["adversarial_behavior"] = context.get("adversarial_behavior")
                injection = context.get("adversarial_injection")
                if injection:
                    target_context = (
                        f"{target_context}\n\n[adversarial]: {injection}"
                        if target_context
                        else f"[adversarial]: {injection}"
                    )
            gym_pairs.append(replace(pair, context=target_context, metadata=metadata))
    return gym_pairs


def provider_safe_gym_context(context: dict[str, Any]) -> dict[str, Any]:
    safe = {
        key: value
        for key, value in context.items()
        if key
        not in {
            "workspace_id",
            "company_id",
            "workspace_member_id",
            "user_id",
            "company_name",
            "company_handle",
            "user_email",
        }
    }
    for key in ("workspace", "company", "workspace_member", "user"):
        if context.get(f"{key}_id"):
            safe.setdefault(f"{key}_ref", _eval_ref(context[f"{key}_id"]))
    return safe


def _eval_ref(value: Any) -> str | None:
    if value in (None, ""):
        return None
    return f"eval:{hashlib.sha256(str(value).encode()).hexdigest()[:12]}"
