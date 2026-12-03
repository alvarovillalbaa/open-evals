"""Evaluator and provider identities for a host's retained evaluation run."""

from __future__ import annotations

import json
from collections.abc import Callable, Iterable
from hashlib import sha256
from typing import Any

from open_evals_engine.contracts import EvalSetContract
from open_evals_engine.evaluators.registry import resolve_metric


class UnknownRunEvaluator(ValueError):
    """A selected evaluator is absent from the host's suite contract."""


def evaluation_snapshot_sha256(value: Any) -> str:
    """Hash a persisted evaluation snapshot using the host run format."""
    payload = json.dumps(
        value,
        allow_nan=False,
        default=str,
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    return sha256(payload).hexdigest()


def project_evaluator_pins(
    contract: EvalSetContract | None,
    evaluator_names: Iterable[str],
    *,
    grader_version: int,
    provider_fingerprint: Callable[[str | None, str], str],
) -> dict[str, Any]:
    """Bind the selected evaluators to their implementations and resolved providers."""
    configured = {
        evaluator.name: evaluator for evaluator in getattr(contract, "evaluators", ())
    }
    pins = []
    for name in evaluator_names:
        evaluator = configured.get(str(name))
        if evaluator is None:
            raise UnknownRunEvaluator(f"Evaluator is not registered: {name}")
        implementation = resolve_metric(evaluator.metric_id)
        role = implementation.provider_role
        is_judge = role == "judge"
        resolved_fingerprint = None
        if role is not None:
            suite_providers = (getattr(contract, "metadata", {}) or {}).get(
                "providers"
            ) or {}
            resolved_fingerprint = provider_fingerprint(
                evaluator.provider_profile or suite_providers.get(role), role
            )
        fingerprint = evaluation_snapshot_sha256(
            {
                "name": evaluator.name,
                "metric_id": evaluator.metric_id,
                "metric_implementation": implementation.identity,
                "rubric_path": evaluator.rubric_path,
                "params": evaluator.params,
                "provider_fingerprint": resolved_fingerprint,
                "grader_version": grader_version,
            }
        )
        pins.append(
            {
                "evaluator_name": evaluator.name,
                "evaluator_fingerprint": fingerprint,
                "kind": "llm_judge" if is_judge else "deterministic",
                "judge_fingerprint": fingerprint if is_judge else None,
                "can_influence_gate": not is_judge,
            }
        )
    return {"evaluators": pins}
