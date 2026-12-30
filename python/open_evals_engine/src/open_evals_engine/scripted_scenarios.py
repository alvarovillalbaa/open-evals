"""Seal scripted scenario variants and replay their observed target turns."""

from __future__ import annotations

import json
from dataclasses import replace
from hashlib import sha256
from typing import Any

from open_evals_engine.artifacts import (
    PLAN_BYTES,
    RECORD_BYTES,
    ArtifactError,
    _fields,
    _fingerprint,
    _identifier,
    encode_artifact,
    parse_artifact,
    validate_json,
)
from open_evals_engine.contracts import EvalCase
from open_evals_engine.scenario_contracts import (
    ScenarioInstance,
    compile_scenario_instances,
    read_scenario_suite,
)
from open_evals_engine.scenario_navigator import (
    DeterministicNavigator,
    ScenarioNavigatorRunner,
)

PLAN_SCHEMA = "open-evals-scripted-scenario-plan-v1"
RECORD_SCHEMA = "open-evals-scripted-scenario-replay-v1"
REPLAY_BYTES = RECORD_BYTES
VERIFY_BYTES = 2 * RECORD_BYTES + 1024
_MAX_CASES = 100


def _checked_json(value: Any, depth: int) -> None:
    try:
        validate_json(value, max_depth=depth)
    except UnicodeError as exc:
        raise ArtifactError("invalid_scripted_scenario_text") from exc


def _turns(instance: ScenarioInstance, intents: dict[str, tuple[str, ...]]) -> None:
    scripted = instance.simulator.get("scripted_turns", [])
    forced = instance.simulator.get("forced_turns", [])
    if (
        not isinstance(scripted, list)
        or not isinstance(forced, list)
        or max(len(scripted), len(forced)) > 50
    ):
        raise ArtifactError("invalid_scripted_scenario_turns")
    for turn in scripted:
        message = turn.get("message") if isinstance(turn, dict) else turn
        if not isinstance(message, str) or not message.strip():
            raise ArtifactError("invalid_scripted_scenario_turns")
    for turn in forced:
        item = _fields(turn, {"message"}, {"message", "position", "when"})
        message = item["message"]
        when = _fields(item.get("when", {}), set(), {"agent_intent"})
        intent = when.get("agent_intent")
        position = item.get("position")
        if (
            not isinstance(message, str)
            or not message.strip()
            or position not in (None, "opening")
            or (intent is None and position != "opening")
        ):
            raise ArtifactError("invalid_scripted_forced_turn")
        if intent is not None and (
            not isinstance(intent, str) or intent not in intents
        ):
            raise ArtifactError("scripted_forced_turn_intent_unregistered")


def _intent_phrases(value: Any) -> dict[str, tuple[str, ...]]:
    if not isinstance(value, dict) or len(value) > 32:
        raise ArtifactError("invalid_scripted_scenario_intents")
    intents = {}
    for key, phrases in value.items():
        _identifier(key)
        if (
            not isinstance(phrases, list)
            or not 1 <= len(phrases) <= 32
            or any(
                not isinstance(phrase, str) or not phrase.strip() or len(phrase) > 256
                for phrase in phrases
            )
        ):
            raise ArtifactError("invalid_scripted_scenario_intents")
        intents[key] = tuple(phrase.strip().lower() for phrase in phrases)
    return intents


def _compile(
    value: Any,
) -> tuple[dict, dict[str, ScenarioInstance], dict[str, tuple[str, ...]]]:
    fields = {"schema", "suite_id", "seed", "source", "intent_phrases"}
    request = _fields(value, fields, fields)
    _checked_json(request, 28)
    if request["schema"] != PLAN_SCHEMA:
        raise ArtifactError("unsupported_scripted_scenario_plan")
    suite_id = _identifier(request["suite_id"])
    seed = request["seed"]
    if type(seed) is not int or not 0 <= seed <= 2**31 - _MAX_CASES:
        raise ArtifactError("invalid_scripted_scenario_seed")
    intents = _intent_phrases(request["intent_phrases"])
    source = _fields(request["source"], {"text", "sha256"}, {"text", "sha256"})
    if not isinstance(source["text"], str):
        raise ArtifactError("invalid_scripted_scenario_source")
    try:
        raw = source["text"].encode("utf-8")
    except UnicodeError as exc:
        raise ArtifactError("invalid_scripted_scenario_source") from exc
    if len(raw) > PLAN_BYTES:
        raise ArtifactError("artifact_too_large")
    digest = sha256(raw).hexdigest()
    if source["sha256"] != digest:
        raise ArtifactError("scripted_scenario_source_pin_mismatch")
    payload = parse_artifact(raw, PLAN_BYTES)
    _checked_json(payload, 25)
    payload = _fields(payload, {"version", "scenarios"}, {"version", "scenarios"})
    if (
        type(payload["version"]) is not int
        or payload["version"] != 1
        or not isinstance(payload["scenarios"], list)
        or not 1 <= len(payload["scenarios"]) <= _MAX_CASES
    ):
        raise ArtifactError("invalid_scripted_scenario_suite")
    try:
        scenarios = read_scenario_suite(payload)
    except (ValueError, AttributeError, TypeError, OverflowError) as exc:
        raise ArtifactError("invalid_scripted_scenario_suite") from exc
    if sum(item.execution.max_variations for item in scenarios) > _MAX_CASES:
        raise ArtifactError("scripted_scenario_case_count_outside_limits")
    cases, bindings = [], {}
    for scenario in scenarios:
        _identifier(scenario.id)
        for instance in compile_scenario_instances(scenario, seed=seed):
            _turns(instance, intents)
            case_id = _identifier(f"{scenario.id}:{instance.variant_id}")
            bindings[case_id] = instance
            cases.append(
                {
                    "case_id": case_id,
                    "scenario_id": scenario.id,
                    "variant_id": instance.variant_id,
                    "seed": instance.random_seed,
                    "scenario_fingerprint": scenario.fingerprint,
                    "instance_fingerprint": instance.fingerprint,
                    "max_user_turns": scenario.execution.max_user_turns,
                }
            )
    body = {
        "schema": PLAN_SCHEMA,
        "suite_id": suite_id,
        "source_sha256": digest,
        "request_fingerprint": _fingerprint(request),
        "cases": cases,
    }
    return {**body, "fingerprint": _fingerprint(body)}, bindings, intents


def prepare_scripted_scenarios(value: Any) -> dict[str, Any]:
    return _compile(value)[0]


def replay_scripted_scenario(value: Any) -> dict[str, Any]:
    fields = {
        "plan",
        "expected_plan_fingerprint",
        "case_id",
        "target_slug",
        "observations",
    }
    request = _fields(value, fields, fields)
    plan, bindings, intents = _compile(request["plan"])
    if plan["fingerprint"] != request["expected_plan_fingerprint"]:
        raise ArtifactError("scripted_scenario_plan_pin_mismatch")
    identity, target = (
        _identifier(request["case_id"]),
        _identifier(request["target_slug"]),
    )
    instance = bindings.get(identity)
    if instance is None:
        raise ArtifactError("unknown_scripted_scenario_case")
    observations = request["observations"]
    if (
        not isinstance(observations, list)
        or len(observations) > instance.scenario.execution.max_user_turns
    ):
        raise ArtifactError("invalid_scripted_scenario_observations")
    for item in observations:
        fields = {"input", "output", "trace"}
        _fields(item, fields, fields)
        _checked_json(item, 24)
        if (
            not isinstance(item["input"], str)
            or not isinstance(item["trace"], list)
            or not all(isinstance(entry, dict) for entry in item["trace"])
        ):
            raise ArtifactError("invalid_scripted_scenario_observations")

    remaining = iter(observations)

    def observed(pair: EvalCase, _: ScenarioInstance) -> EvalCase:
        item = next(remaining, None)
        if item is None:
            raise ArtifactError("missing_scripted_scenario_observation")
        if item["input"] != pair.input:
            raise ArtifactError("scripted_scenario_input_mismatch")
        return replace(pair, output=item["output"], trace=item["trace"])

    try:
        result = ScenarioNavigatorRunner(
            navigator=DeterministicNavigator(intent_phrases=intents),
            target_runner=observed,
        ).run(
            instance=instance,
            target_slug=target,
        )
    except ArtifactError:
        raise
    except (AttributeError, TypeError, ValueError) as exc:
        raise ArtifactError("invalid_scripted_scenario_turn_evidence") from exc
    if next(remaining, None) is not None:
        raise ArtifactError("extra_scripted_scenario_observation")
    body = {
        "schema": RECORD_SCHEMA,
        "case_id": identity,
        "plan_fingerprint": plan["fingerprint"],
        "observations_sha256": _fingerprint(observations),
        "evaluation": instance.scenario.evaluation,
        "run": json.loads(encode_artifact(result.to_dict())),
    }
    if len(encode_artifact(body)) > RECORD_BYTES - 1024:
        raise ArtifactError("scripted_scenario_replay_too_large")
    return {**body, "fingerprint": _fingerprint(body)}


def verify_scripted_scenario(value: Any) -> dict[str, Any]:
    fields = {"request", "record", "expected_fingerprint"}
    verify = _fields(value, fields, fields)
    result = replay_scripted_scenario(verify["request"])
    _checked_json(verify["record"], 32)
    if verify["expected_fingerprint"] != result["fingerprint"] or encode_artifact(
        verify["record"]
    ) != encode_artifact(result):
        raise ArtifactError("scripted_scenario_replay_mismatch")
    return {
        "verified": True,
        "fingerprint": result["fingerprint"],
        "status": result["run"]["status"],
    }
