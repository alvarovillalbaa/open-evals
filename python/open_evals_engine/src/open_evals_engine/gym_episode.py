"""Execute and replay bounded episodes against deployer-selected fixtures."""

from __future__ import annotations

import hashlib
import json
import math
import re
from collections.abc import Callable, Mapping
from contextlib import AbstractContextManager
from copy import deepcopy
from dataclasses import dataclass
from typing import Any, Protocol

from . import __version__
from .artifacts import PLAN_BYTES, ArtifactError, parse_artifact, validate_json

PLAN_SCHEMA = "open-evals-gym-plan-v1"
RECORD_SCHEMA = "open-evals-gym-episode-v1"
AGENT_PLAN_SCHEMA = "open-evals-gym-plan-v2"
AGENT_RECORD_SCHEMA = "open-evals-gym-episode-v2"
FIXTURE_CONTROL_SCHEMA = "open-evals-gym-fixture-control-v1"
_IDENTITY = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}")
_SHA256 = re.compile(r"[a-f0-9]{64}")
_MAX_STEPS = 64
_MAX_TURN_TOKENS = 2**32 - 1
_MAX_AGENT_TOKENS = _MAX_STEPS * 2 * _MAX_TURN_TOKENS
_VALUE_BYTES = 8192
_MAX_EVIDENCE_VALUE_BYTES = 1_000_000
GYM_RECORD_BYTES = 2_000_000
GYM_INSPECT_BYTES = GYM_RECORD_BYTES + 1024
GYM_MAX_HISTORY_STEPS = 16
_END_STATES = ("terminated", "environment_truncated", "step_limit")
_MISSING = object()


@dataclass(frozen=True)
class Transition:
    observation: Any
    reward: int | float
    terminated: bool
    truncated: bool


class EpisodeEnvironment(Protocol):
    def reset(self, seed: int) -> Any: ...
    def step(self, action: Any) -> Transition: ...
    def assertion_state(self) -> dict[str, Any]: ...


@dataclass(frozen=True)
class EnvironmentBinding:
    fingerprint: str
    open: Callable[[dict[str, Any]], AbstractContextManager[EpisodeEnvironment]]
    max_evidence_value_bytes: int = _VALUE_BYTES
    oracle_actions: Callable[[dict[str, Any], int], list[Any]] | None = None


@dataclass(frozen=True)
class PublicTurn:
    step: int
    observation: Any
    action: Any
    reward: int | float


@dataclass(frozen=True)
class Observation:
    step: int
    value: Any
    previous_reward: int | float | None
    history: tuple[PublicTurn, ...] = ()


@dataclass(frozen=True)
class AgentDecision:
    provider: str
    model: str
    request_id: str
    action: Any
    usage: dict[str, int] | None = None


@dataclass(frozen=True)
class AgentBinding:
    fingerprint: str
    provider: str
    model: str
    open: Callable[[], AbstractContextManager[Callable[[Observation], AgentDecision]]]
    history_steps: int = 0


@dataclass(frozen=True)
class _AgentFailure:
    reason: str


def encode_episode(value: Any, *, max_depth: int = 32, sort_keys: bool = True) -> bytes:
    """Keep the type of numeric actions and observations in the episode wire."""
    try:
        validate_json(value, max_depth=max_depth)
        return json.dumps(
            value,
            sort_keys=sort_keys,
            separators=(",", ":"),
            ensure_ascii=False,
            allow_nan=False,
        ).encode("utf-8")
    except (UnicodeError, RecursionError) as exc:
        raise ArtifactError("invalid_gym_evidence") from exc


def _copy_json(value: Any, limit: int = _VALUE_BYTES, *, max_depth: int = 32) -> Any:
    return parse_artifact(encode_episode(value, max_depth=max_depth), limit)


def _hash(value: Any) -> str:
    return hashlib.sha256(encode_episode(value)).hexdigest()


def _object(value: Any, fields: set[str]) -> dict[str, Any]:
    if not isinstance(value, dict) or value.keys() != fields:
        raise ArtifactError("invalid_gym_fields")
    return value


def _bounded_reward(value: Any) -> bool:
    return type(value) in (int, float) and -1e12 <= value <= 1e12


def read_gym_agent_pin(value: Any) -> dict[str, str]:
    agent = _object(value, {"id", "fingerprint", "provider", "model"})
    if (
        any(
            not isinstance(agent[key], str) or not _IDENTITY.fullmatch(agent[key])
            for key in ("id", "provider", "model")
        )
        or not isinstance(agent["fingerprint"], str)
        or not _SHA256.fullmatch(agent["fingerprint"])
    ):
        raise ArtifactError("invalid_gym_agent_pin")
    return agent


def _read_plan(value: Any) -> dict[str, Any]:
    value = _copy_json(value, 128_000)
    managed = isinstance(value, dict) and value.get("schema") == AGENT_PLAN_SCHEMA
    metered = managed and "stop_policy" in value
    has_evidence_limit = isinstance(value, dict) and "max_evidence_value_bytes" in value
    has_reset_pin = isinstance(value, dict) and "fixture_reset_fingerprint" in value
    plan = _object(
        value,
        {
            "schema",
            "episode_id",
            "row_id",
            "fixture",
            "task",
            "seed",
            "max_steps",
            "gate",
        }
        | ({"agent"} if managed else set())
        | ({"stop_policy"} if metered else set())
        | ({"max_evidence_value_bytes"} if has_evidence_limit else set())
        | ({"fixture_reset_fingerprint"} if has_reset_pin else set()),
    )
    fixture = _object(plan["fixture"], {"id", "fingerprint"})
    gate_fields = {"expected_end", "min_reward", "state_equals"}
    gate = plan["gate"]
    if managed and isinstance(gate, dict) and "max_agent_tokens" in gate:
        gate_fields.add("max_agent_tokens")
        if (
            type(gate["max_agent_tokens"]) is not int
            or not 0 <= gate["max_agent_tokens"] <= _MAX_AGENT_TOKENS
        ):
            raise ArtifactError("invalid_gym_token_gate")
    if metered:
        maximum = _object(plan["stop_policy"], {"max_agent_tokens"})["max_agent_tokens"]
        if type(maximum) is not int or not 0 <= maximum <= _MAX_AGENT_TOKENS:
            raise ArtifactError("invalid_gym_token_stop_policy")
    gate = _object(gate, gate_fields)
    if (
        plan["schema"] not in (PLAN_SCHEMA, AGENT_PLAN_SCHEMA)
        or any(
            not isinstance(identity, str) or not _IDENTITY.fullmatch(identity)
            for identity in (plan["episode_id"], plan["row_id"], fixture["id"])
        )
        or not isinstance(fixture["fingerprint"], str)
        or not _SHA256.fullmatch(fixture["fingerprint"])
        or type(plan["seed"]) is not int
        or not 0 <= plan["seed"] <= 2**53 - 1
        or type(plan["max_steps"]) is not int
        or not 1 <= plan["max_steps"] <= _MAX_STEPS
        or not isinstance(plan["task"], dict)
        or gate["expected_end"] not in _END_STATES
        or not _bounded_reward(gate["min_reward"])
    ):
        raise ArtifactError("invalid_gym_plan")
    if managed:
        read_gym_agent_pin(plan["agent"])
    if has_reset_pin and (
        not isinstance(plan["fixture_reset_fingerprint"], str)
        or not _SHA256.fullmatch(plan["fixture_reset_fingerprint"])
    ):
        raise ArtifactError("invalid_gym_fixture_reset_pin")
    if has_evidence_limit and (
        type(plan["max_evidence_value_bytes"]) is not int
        or not _VALUE_BYTES
        <= plan["max_evidence_value_bytes"]
        <= _MAX_EVIDENCE_VALUE_BYTES
    ):
        raise ArtifactError("invalid_gym_evidence_value_limit")
    _copy_json(plan["task"])
    assertions = gate["state_equals"]
    if not isinstance(assertions, list) or len(assertions) > 16:
        raise ArtifactError("invalid_gym_assertions")
    seen = set()
    for assertion in assertions:
        path = _object(assertion, {"path", "value"})["path"]
        if (
            not isinstance(path, list)
            or not 1 <= len(path) <= 16
            or any(not isinstance(key, str) or not 1 <= len(key) <= 128 for key in path)
        ):
            raise ArtifactError("invalid_gym_state_path")
        if tuple(path) in seen:
            raise ArtifactError("duplicate_gym_state_path")
        seen.add(tuple(path))
    return plan


def _state_checks(
    state: dict[str, Any], expected: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    checks = []
    for assertion in expected:
        current: Any = state
        for key in assertion["path"]:
            current = (
                current.get(key, _MISSING) if isinstance(current, dict) else _MISSING
            )
        passed = current is not _MISSING and encode_episode(current) == encode_episode(
            assertion["value"]
        )
        checks.append({"path": assertion["path"], "passed": passed})
    return checks


def _assertion_state(environment: EpisodeEnvironment, limit: int) -> dict[str, Any]:
    state = _copy_json(environment.assertion_state(), limit)
    if not isinstance(state, dict):
        raise ArtifactError("invalid_gym_assertion_state")
    return state


def _read_agent_decision(value: Any, agent: dict[str, str], seen: set[str]):
    if not isinstance(value, AgentDecision) or (value.provider, value.model) != (
        agent["provider"],
        agent["model"],
    ):
        raise ArtifactError("invalid_gym_agent_receipt")
    if (
        not isinstance(value.request_id, str)
        or not _IDENTITY.fullmatch(value.request_id)
        or value.request_id in seen
    ):
        raise ArtifactError("invalid_gym_agent_receipt")
    usage = None
    if value.usage is not None:
        counts = _object(value.usage, {"input_tokens", "output_tokens"})
        if any(
            type(count) is not int or not 0 <= count <= _MAX_TURN_TOKENS
            for count in counts.values()
        ):
            raise ArtifactError("invalid_gym_agent_usage")
        usage = dict(counts)
    action = _copy_json(value.action)
    seen.add(value.request_id)
    return action, {
        "provider": value.provider,
        "model": value.model,
        "request_id": value.request_id,
        "usage": usage,
    }


def _archived_agent_decision(item: dict[str, Any]) -> AgentDecision:
    receipt = _object(
        item.get("agent_receipt"), {"provider", "model", "request_id", "usage"}
    )
    return AgentDecision(action=item["action"], **receipt)


def _read_episode(value: Any) -> dict[str, Any]:
    record = _copy_json(value, GYM_RECORD_BYTES)
    if not isinstance(record, dict) or record.get("schema") not in (
        RECORD_SCHEMA,
        AGENT_RECORD_SCHEMA,
    ):
        raise ArtifactError("unsupported_gym_record")
    steps = record.get("steps")
    if (
        not isinstance(steps, list)
        or len(steps) > _MAX_STEPS
        or (record["schema"] == RECORD_SCHEMA and not steps)
        or any(not isinstance(step, dict) or "action" not in step for step in steps)
    ):
        raise ArtifactError("invalid_gym_record_steps")
    return record


def _read_archived_failure(failure: Any, step_count: int) -> dict[str, Any] | None:
    if failure is None:
        return None
    if not isinstance(failure, dict):
        raise ArtifactError("invalid_gym_agent_failure")
    reason = failure.get("reason")
    keys = {"step", "reason"}
    if reason == "action_rejected":
        keys |= {"action", "agent_receipt"}
    elif reason not in ("invocation_error", "invalid_receipt"):
        raise ArtifactError("invalid_gym_agent_failure")
    _object(failure, keys)
    if type(failure["step"]) is not int or failure["step"] != step_count:
        raise ArtifactError("invalid_gym_agent_failure")
    return failure


def _validate_transition(result: Transition) -> None:
    if (
        not isinstance(result, Transition)
        or not _bounded_reward(result.reward)
        or type(result.terminated) is not bool
        or type(result.truncated) is not bool
        or (result.terminated and result.truncated)
    ):
        raise ArtifactError("invalid_gym_transition")


@dataclass
class _TokenBudget:
    maximum: int | None
    used: int = 0

    def start(self) -> str:
        return "token_budget_exhausted" if self.maximum == 0 else "step_limit"

    def after_step(
        self, receipt: dict[str, Any] | None, transition: Transition, more_steps: bool
    ) -> str:
        end = (
            "terminated"
            if transition.terminated
            else "environment_truncated"
            if transition.truncated
            else "step_limit"
        )
        if self.maximum is None:
            return end
        usage = receipt["usage"] if receipt is not None else None
        if usage is None:
            return "token_usage_unavailable"
        self.used += sum(usage.values())
        if self.used > self.maximum or (
            self.used == self.maximum and end == "step_limit" and more_steps
        ):
            return "token_budget_exhausted"
        return end


def _finish_episode(
    plan: dict[str, Any],
    opening: Any,
    steps: list[dict[str, Any]],
    final_state: dict[str, Any],
    end: str,
    failure: dict[str, Any] | None,
    *,
    engine_version: str = __version__,
) -> dict[str, Any]:
    total_reward = math.fsum(step["reward"] for step in steps)
    gate = plan["gate"]
    checks = {
        "end": end == gate["expected_end"],
        "reward": total_reward >= gate["min_reward"],
        "state_equals": _state_checks(final_state, gate["state_equals"]),
    }
    managed = plan["schema"] == AGENT_PLAN_SCHEMA
    if managed:
        usage = [step["agent_receipt"]["usage"] for step in steps]
        if failure and failure["reason"] == "action_rejected":
            usage.append(failure["agent_receipt"]["usage"])
        total_tokens = None
        if end != "agent_unavailable" and all(item is not None for item in usage):
            total_tokens = sum(sum(item.values()) for item in usage)
        if "max_agent_tokens" in gate:
            checks["agent_tokens"] = (
                total_tokens is not None and total_tokens <= gate["max_agent_tokens"]
            )
    passed = (
        checks["end"]
        and checks["reward"]
        and checks.get("agent_tokens", True)
        and all(check["passed"] for check in checks["state_equals"])
    )
    body = {
        "schema": AGENT_RECORD_SCHEMA if managed else RECORD_SCHEMA,
        "plan": plan,
        "plan_fingerprint": _hash(plan),
        "opening": opening,
        "steps": steps,
        "final_state": final_state,
        "end": end,
        "total_reward": total_reward,
        "checks": checks,
        "decision": "infrastructure_error"
        if end in ("agent_unavailable", "token_usage_unavailable")
        else "pass"
        if passed
        else "fail",
    }
    if managed:
        body.update(agent_failure=failure, total_agent_tokens=total_tokens)
    body["engine_version"] = engine_version
    record = {**body, "fingerprint": _hash(body)}
    if len(encode_episode(record)) > GYM_RECORD_BYTES:
        raise ArtifactError("artifact_too_large")
    return record


def inspect_gym_episode(value: Any) -> dict[str, Any]:
    """Check pinned archived evidence without opening an environment or policy."""
    request = _object(value, {"record", "expected_fingerprint"})
    expected = request["expected_fingerprint"]
    if not isinstance(expected, str) or not _SHA256.fullmatch(expected):
        raise ArtifactError("invalid_gym_episode_pin")
    record = _read_episode(request["record"])
    if expected != record.get("fingerprint"):
        raise ArtifactError("gym_episode_pin_mismatch")

    plan = _read_plan(record.get("plan"))
    managed = record["schema"] == AGENT_RECORD_SCHEMA
    if managed != (plan["schema"] == AGENT_PLAN_SCHEMA):
        raise ArtifactError("gym_record_plan_schema_mismatch")
    engine_version = record.get("engine_version")
    if not isinstance(engine_version, str) or not _IDENTITY.fullmatch(engine_version):
        raise ArtifactError("invalid_gym_record_engine_version")
    evidence_limit = plan.get("max_evidence_value_bytes", _VALUE_BYTES)
    opening = _copy_json(record.get("opening"), evidence_limit)
    final_state = _copy_json(record.get("final_state"), evidence_limit)
    if not isinstance(final_state, dict):
        raise ArtifactError("invalid_gym_assertion_state")

    steps = record["steps"]
    failure = (
        _read_archived_failure(record.get("agent_failure"), len(steps))
        if managed
        else None
    )
    if len(steps) > plan["max_steps"] or (failure and len(steps) == plan["max_steps"]):
        raise ArtifactError("invalid_gym_record_steps")
    fields = {"action", "observation", "reward", "terminated", "truncated"}
    if managed:
        fields.add("agent_receipt")
    seen: set[str] = set()
    budget = _TokenBudget(plan.get("stop_policy", {}).get("max_agent_tokens"))
    end = budget.start()
    for index, step in enumerate(steps):
        if end != "step_limit":
            raise ArtifactError("gym_actions_after_end")
        _object(step, fields)
        result = Transition(
            _copy_json(step["observation"], evidence_limit),
            step["reward"],
            step["terminated"],
            step["truncated"],
        )
        _validate_transition(result)
        receipt = None
        if managed:
            _, receipt = _read_agent_decision(
                _archived_agent_decision(step), plan["agent"], seen
            )
        else:
            _copy_json(step["action"])
        end = budget.after_step(receipt, result, index + 1 < plan["max_steps"])
    if failure:
        if end != "step_limit":
            raise ArtifactError("gym_actions_after_end")
        if failure["reason"] == "action_rejected":
            _read_agent_decision(_archived_agent_decision(failure), plan["agent"], seen)
            end = "action_rejected"
        else:
            end = "agent_unavailable"
    elif end == "step_limit" and len(steps) != plan["max_steps"]:
        raise ArtifactError("gym_actions_exhausted")

    rebuilt = _finish_episode(
        plan, opening, steps, final_state, end, failure, engine_version=engine_version
    )
    if encode_episode(rebuilt) != encode_episode(record):
        raise ArtifactError("gym_episode_evidence_mismatch")
    return {
        "scope": "archived_evidence",
        "fingerprint": expected,
        "plan_fingerprint": rebuilt["plan_fingerprint"],
        "decision": rebuilt["decision"],
        "end": end,
        "steps": len(steps),
        "total_reward": rebuilt["total_reward"],
        **({"total_agent_tokens": rebuilt["total_agent_tokens"]} if managed else {}),
    }


class GymEpisodeRunner:
    """EnvironmentRunner for isolated, deterministic fixture sessions."""

    def __init__(
        self,
        fixtures: Mapping[str, EnvironmentBinding],
        *,
        agents: Mapping[str, AgentBinding] | None = None,
    ):
        self._fixtures = dict(fixtures)
        self._agents = dict(agents or {})

    def run_task(
        self, environment_spec: Any, subject_spec: Callable[[Observation], Any]
    ) -> dict[str, Any]:
        plan = _read_plan(environment_spec)
        if plan["schema"] != PLAN_SCHEMA:
            raise ArtifactError("gym_plan_requires_registered_agent")
        return self._run(plan, self._fixture(plan), subject_spec)

    def _fixture(self, plan: dict[str, Any]) -> EnvironmentBinding:
        binding = self._fixtures.get(plan["fixture"]["id"])
        if binding is None or binding.fingerprint != plan["fixture"]["fingerprint"]:
            raise ArtifactError("gym_fixture_pin_mismatch")
        if (
            type(binding.max_evidence_value_bytes) is not int
            or not _VALUE_BYTES
            <= binding.max_evidence_value_bytes
            <= _MAX_EVIDENCE_VALUE_BYTES
            or plan.get("max_evidence_value_bytes", _VALUE_BYTES)
            > binding.max_evidence_value_bytes
        ):
            raise ArtifactError("gym_fixture_evidence_value_limit_mismatch")
        return binding

    def qualify_fixture(self, value: Any) -> dict[str, Any]:
        """Check the reset state and run the registered solution without an agent."""
        original = _read_plan(value)
        plan = {
            key: original[key]
            for key in (
                "row_id",
                "fixture",
                "task",
                "seed",
                "max_steps",
                "max_evidence_value_bytes",
            )
            if key in original
        }
        plan.update(
            schema=PLAN_SCHEMA,
            gate={
                key: original["gate"][key]
                for key in ("expected_end", "min_reward", "state_equals")
            },
        )
        plan["episode_id"] = f"fixture-control/{_hash(plan)}"
        binding = self._fixture(plan)
        if binding.oracle_actions is None:
            raise ArtifactError("gym_fixture_oracle_unavailable")

        limit = plan.get("max_evidence_value_bytes", _VALUE_BYTES)
        with binding.open(deepcopy(plan["task"])) as environment:
            opening = _copy_json(environment.reset(plan["seed"]), limit)
            state = _assertion_state(environment, limit)
        reset_pin = _hash([opening, state])
        gate = plan["gate"]
        noop = {
            "reward_passed": gate["min_reward"] <= 0,
            "state_passed": all(
                check["passed"] for check in _state_checks(state, gate["state_equals"])
            ),
        }
        actions = binding.oracle_actions(deepcopy(plan["task"]), plan["seed"])
        oracle = self.run_actions(
            {
                "plan": {**plan, "fixture_reset_fingerprint": reset_pin},
                "actions": actions,
            }
        )
        body = {
            "schema": FIXTURE_CONTROL_SCHEMA,
            "plan_fingerprint": _hash(plan),
            "reset_fingerprint": reset_pin,
            "no_op": noop,
            "oracle": {
                "episode_fingerprint": oracle["fingerprint"],
                "decision": oracle["decision"],
                "steps": len(oracle["steps"]),
            },
            "decision": "pass"
            if oracle["decision"] == "pass" and not all(noop.values())
            else "fail",
        }
        return {**body, "fingerprint": _hash(body)}

    def run_agent(self, environment_spec: Any) -> dict[str, Any]:
        plan = _read_plan(environment_spec)
        if plan["schema"] != AGENT_PLAN_SCHEMA:
            raise ArtifactError("gym_agent_requires_version_2_plan")
        fixture = self._fixture(plan)
        binding = self._agent(plan)
        if plan.get("stop_policy", {}).get("max_agent_tokens") == 0:
            return self._run(plan, fixture, None)
        with binding.open() as policy:

            def choose(observation: Observation) -> AgentDecision | _AgentFailure:
                try:
                    return policy(observation)
                except Exception:
                    return _AgentFailure("invocation_error")

            return self._run(plan, fixture, choose, history_steps=binding.history_steps)
        raise RuntimeError("A gym agent suppressed an execution error")

    def _agent(self, plan: dict[str, Any]) -> AgentBinding:
        agent = plan["agent"]
        binding = self._agents.get(agent["id"])
        if binding is None or (
            binding.fingerprint,
            binding.provider,
            binding.model,
        ) != (
            agent["fingerprint"],
            agent["provider"],
            agent["model"],
        ):
            raise ArtifactError("gym_agent_pin_mismatch")
        if (
            type(binding.history_steps) is not int
            or not 0 <= binding.history_steps <= GYM_MAX_HISTORY_STEPS
        ):
            raise ArtifactError("invalid_gym_agent_history_steps")
        return binding

    def _run(
        self,
        plan: dict[str, Any],
        binding: EnvironmentBinding,
        choose: Callable[[Observation], Any] | None,
        *,
        history_steps: int = 0,
    ) -> dict[str, Any]:
        managed = plan["schema"] == AGENT_PLAN_SCHEMA
        seen = set()
        steps: list[dict[str, Any]] = []
        failure = None
        budget = _TokenBudget(plan.get("stop_policy", {}).get("max_agent_tokens"))
        end = budget.start()
        evidence_limit = plan.get("max_evidence_value_bytes", _VALUE_BYTES)
        with binding.open(deepcopy(plan["task"])) as environment:
            opening = _copy_json(environment.reset(plan["seed"]), evidence_limit)
            reset_pin = plan.get("fixture_reset_fingerprint")
            if reset_pin is not None and reset_pin != _hash(
                [opening, _assertion_state(environment, evidence_limit)]
            ):
                raise ArtifactError("gym_fixture_reset_mismatch")
            observation = opening
            previous_reward = None
            for index in range(plan["max_steps"]):
                if end != "step_limit":
                    break
                assert choose is not None
                history = tuple(
                    PublicTurn(
                        step,
                        deepcopy(
                            opening if step == 0 else steps[step - 1]["observation"]
                        ),
                        deepcopy(steps[step]["action"]),
                        steps[step]["reward"],
                    )
                    for step in range(max(0, index - history_steps), index)
                )
                reply = choose(
                    Observation(index, deepcopy(observation), previous_reward, history)
                )
                receipt = None
                if managed:
                    if not isinstance(reply, _AgentFailure):
                        try:
                            action, receipt = _read_agent_decision(
                                reply, plan["agent"], seen
                            )
                        except ArtifactError:
                            reply = _AgentFailure("invalid_receipt")
                    if isinstance(reply, _AgentFailure):
                        failure = {"step": index, "reason": reply.reason}
                        end = "agent_unavailable"
                        break
                else:
                    action = _copy_json(reply)
                try:
                    result = environment.step(deepcopy(action))
                except ValueError as exc:
                    if not managed:
                        raise ArtifactError("gym_action_rejected") from exc
                    failure = {
                        "step": index,
                        "reason": "action_rejected",
                        "action": action,
                        "agent_receipt": receipt,
                    }
                    end = "action_rejected"
                    break
                _validate_transition(result)
                observation, previous_reward = (
                    _copy_json(result.observation, evidence_limit),
                    result.reward,
                )
                step = {
                    "action": action,
                    "observation": observation,
                    "reward": result.reward,
                    "terminated": result.terminated,
                    "truncated": result.truncated,
                }
                if managed:
                    step["agent_receipt"] = receipt
                steps.append(step)
                end = budget.after_step(receipt, result, index + 1 < plan["max_steps"])
            final_state = _assertion_state(environment, evidence_limit)
            return _finish_episode(plan, opening, steps, final_state, end, failure)
        raise RuntimeError("A gym fixture suppressed an execution error")

    def run_actions(self, value: Any) -> dict[str, Any]:
        request = _object(_copy_json(value, PLAN_BYTES), {"plan", "actions"})
        actions = request["actions"]
        if not isinstance(actions, list) or not 1 <= len(actions) <= _MAX_STEPS:
            raise ArtifactError("invalid_gym_actions")
        for action in actions:
            _copy_json(action)

        def act(observation: Observation) -> Any:
            if observation.step >= len(actions):
                raise ArtifactError("gym_actions_exhausted")
            return actions[observation.step]

        record = self.run_task(request["plan"], act)
        if len(record["steps"]) != len(actions):
            raise ArtifactError("gym_actions_after_end")
        return record

    def verify(self, value: Any) -> dict[str, Any]:
        record = _read_episode(value)
        if record.get("engine_version") != __version__:
            raise ArtifactError("gym_record_engine_version_mismatch")
        managed = record["schema"] == AGENT_RECORD_SCHEMA
        steps = record["steps"]
        if managed:
            replayed = self._replay_agent(
                record.get("plan"), steps, record.get("agent_failure")
            )
        else:
            replayed = self.run_actions(
                {
                    "plan": record.get("plan"),
                    "actions": [step["action"] for step in steps],
                }
            )
        if encode_episode(replayed) != encode_episode(record):
            raise ArtifactError("gym_record_replay_mismatch")
        return {
            "verified": True,
            "fingerprint": replayed["fingerprint"],
            "decision": replayed["decision"],
        }

    def _replay_agent(
        self, raw_plan: Any, steps: list[dict[str, Any]], failure: Any
    ) -> dict[str, Any]:
        plan = _read_plan(raw_plan)
        if plan["schema"] != AGENT_PLAN_SCHEMA:
            raise ArtifactError("gym_agent_requires_version_2_plan")
        failure = _read_archived_failure(failure, len(steps))

        def choose(observation: Observation) -> AgentDecision | _AgentFailure:
            if observation.step < len(steps):
                return _archived_agent_decision(steps[observation.step])
            if failure is None or observation.step != failure["step"]:
                raise ArtifactError("gym_actions_exhausted")
            if failure["reason"] == "action_rejected":
                return _archived_agent_decision(failure)
            return _AgentFailure(failure["reason"])

        return self._run(plan, self._fixture(plan), choose)
