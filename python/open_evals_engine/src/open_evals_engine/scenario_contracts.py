"""Scenario contracts for navigator-driven multi-turn evals."""

from __future__ import annotations

import hashlib
from dataclasses import asdict, dataclass, field
from collections.abc import Callable
from typing import Any

from open_evals_engine.scenario_context_fingerprint import scenario_context_fingerprint


@dataclass(frozen=True)
class ScenarioExecution:
    max_user_turns: int = 6
    max_variations: int = 1
    prompt_composition_profile: str | None = None
    stop_conditions: tuple[str, ...] = (
        "objective_completed",
        "agent_hard_failure",
        "conversation_stalled",
    )


@dataclass(frozen=True)
class ScenarioContract:
    id: str
    objective: str
    description: str = ""
    simulator: dict[str, Any] = field(default_factory=dict)
    execution: ScenarioExecution = field(default_factory=ScenarioExecution)
    evaluation: dict[str, Any] = field(default_factory=dict)
    context_requirements: dict[str, list[str]] = field(default_factory=dict)
    environment: dict[str, Any] = field(default_factory=dict)
    metadata: dict[str, Any] = field(default_factory=dict)

    @property
    def fingerprint(self) -> str:
        return scenario_context_fingerprint(asdict(self))


@dataclass(frozen=True)
class ScenarioInstance:
    scenario: ScenarioContract
    variant_id: str
    random_seed: int
    simulator: dict[str, Any]
    environment: dict[str, Any]
    metadata: dict[str, Any] = field(default_factory=dict)

    @property
    def fingerprint(self) -> str:
        return scenario_context_fingerprint(asdict(self))


def read_scenario_suite(
    payload: Any,
    *,
    prompt_profile: Callable[[str], str] | None = None,
) -> list[ScenarioContract]:
    raw_scenarios = payload.get("scenarios") if isinstance(payload, dict) else None
    if not isinstance(raw_scenarios, list):
        raise ValueError("Scenario suite must contain scenarios: []")
    scenarios = [
        scenario_from_dict(item, prompt_profile=prompt_profile)
        for item in raw_scenarios
    ]
    if len({item.id for item in scenarios}) != len(scenarios):
        raise ValueError("Scenario IDs must be unique within a suite")
    return scenarios


def compile_scenario_instances(
    scenario: ScenarioContract,
    *,
    seed: int = 1,
) -> list[ScenarioInstance]:
    """Create deterministic scenario instances from a scenario contract."""
    max_variations = max(1, int(scenario.execution.max_variations or 1))
    variants = _variant_payloads(scenario.simulator, limit=max_variations)
    instances: list[ScenarioInstance] = []
    for index, variant in enumerate(variants[:max_variations], start=1):
        variant_id = variant.pop("_variant_id", f"v{index:02d}")
        variant_id = (
            f"v{index:02d}-{hashlib.sha256(str(variant_id).encode()).hexdigest()[:12]}"
        )
        instances.append(
            ScenarioInstance(
                scenario=scenario,
                variant_id=variant_id,
                random_seed=seed + index - 1,
                simulator={**scenario.simulator, **variant},
                environment=dict(scenario.environment),
                metadata={
                    **scenario.metadata,
                    "scenario_id": scenario.id,
                    "scenario_fingerprint": scenario.fingerprint,
                },
            )
        )
    return instances


def scenario_from_dict(
    payload: dict[str, Any],
    *,
    prompt_profile: Callable[[str], str] | None = None,
) -> ScenarioContract:
    if not isinstance(payload, dict):
        raise ValueError("Scenario entries must be mappings")
    scenario_id = str(payload.get("id") or "").strip()
    objective = str(payload.get("objective") or "").strip()
    if not scenario_id or not objective:
        raise ValueError("Scenario entries require id and objective")
    execution_payload = payload.get("execution") or {}
    if not execution_payload:
        execution_payload = {
            "max_user_turns": payload.get("max_turns"),
            "max_variations": payload.get("max_variations"),
        }
    profile = execution_payload.get("prompt_composition_profile")
    if profile is not None:
        if not isinstance(profile, str) or not profile.strip():
            raise ValueError(
                "Scenario prompt composition profile must be a nonempty label"
            )
        if prompt_profile is not None:
            profile = prompt_profile(profile)
    execution = ScenarioExecution(
        max_user_turns=int(execution_payload.get("max_user_turns") or 6),
        max_variations=int(execution_payload.get("max_variations") or 1),
        prompt_composition_profile=profile,
        stop_conditions=tuple(
            execution_payload.get("stop_conditions")
            or ScenarioExecution().stop_conditions
        ),
    )
    if (
        not 1 <= execution.max_user_turns <= 50
        or not 1 <= execution.max_variations <= 100
    ):
        raise ValueError("Scenario execution exceeds turn or variation limits")
    if set(execution.stop_conditions) - set(ScenarioExecution().stop_conditions):
        raise ValueError("Unsupported scenario stop condition")
    simulator = dict(payload.get("simulator") or {})
    if not simulator:
        simulator = {
            "language": (payload.get("user_profile") or {}).get("language"),
            "private_facts": payload.get("user_profile") or {},
            "scripted_turns": payload.get("scripted_turns") or [],
            "opening_intent": payload.get("description") or objective,
        }
    evaluation = dict(payload.get("evaluation") or {})
    if not evaluation:
        evaluation = {
            "expected_flow": payload.get("expected_flow"),
            "semantic_criteria": payload.get("success_criteria") or [],
        }
    eval_items = evaluation.get("eval_items")
    if eval_items is not None:
        if (
            not isinstance(eval_items, list)
            or not eval_items
            or any(not isinstance(name, str) or not name.strip() for name in eval_items)
        ):
            raise ValueError("Scenario evaluation eval_items must be non-empty names")
        normalized_eval_items = [name.strip() for name in eval_items]
        if len(normalized_eval_items) != len(set(normalized_eval_items)):
            raise ValueError("Scenario evaluation eval_items must be unique")
        evaluation["eval_items"] = normalized_eval_items
    return ScenarioContract(
        id=scenario_id,
        objective=objective,
        description=str(payload.get("description") or ""),
        simulator=simulator,
        execution=execution,
        evaluation=evaluation,
        context_requirements=dict(payload.get("context_requirements") or {}),
        environment=dict(payload.get("environment") or {}),
        metadata=dict(payload.get("metadata") or {}),
    )


def _variant_payloads(simulator: dict[str, Any], *, limit: int) -> list[dict[str, Any]]:
    variant_dimensions = simulator.get("variant_dimensions") or {}
    if not isinstance(variant_dimensions, dict) or not variant_dimensions:
        return [{"_variant_id": "default"}]
    variants: list[dict[str, Any]] = [{"_variant_id": "default"}]
    for key, values in variant_dimensions.items():
        if not isinstance(values, list) or not values:
            continue
        next_variants: list[dict[str, Any]] = []
        for base in variants:
            for value in values:
                payload = {**base, key: value}
                payload["_variant_id"] = f"{base.get('_variant_id', 'v')}-{key}:{value}"
                next_variants.append(payload)
                if len(next_variants) >= limit:
                    break
            if len(next_variants) >= limit:
                break
        variants = next_variants
    return variants or [{"_variant_id": "default"}]
