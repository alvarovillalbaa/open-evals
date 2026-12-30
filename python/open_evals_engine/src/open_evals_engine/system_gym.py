"""Use a pinned system graph as a gym policy and replay its archived actions."""

from __future__ import annotations

from collections.abc import Callable
from contextlib import contextmanager
from pathlib import Path
from time import monotonic
from typing import Any

from .artifacts import ArtifactError, encode_artifact, parse_artifact
from .gym_episode import (
    AGENT_RECORD_SCHEMA,
    GYM_MAX_HISTORY_STEPS,
    AgentBinding,
    AgentDecision,
    GymEpisodeRunner,
    Observation,
    PublicTurn,
    _copy_json,
    _hash,
    _IDENTITY,
    _object,
    _SHA256,
    encode_episode,
    inspect_gym_episode,
)
from .gym_release import (
    CALIBRATED_RECORD_SCHEMAS,
    GYM_EVIDENCE_DEPTH,
    GYM_RELEASE_BYTES,
    verify_gym_release,
)
from .system_verifier import SYSTEM_REPLAY_TIMEOUT, verify_system_archive

POLICY_SCHEMA = "open-evals-system-gym-policy-v1"
VERIFICATION_SCHEMA = "open-evals-system-gym-verification-v1"
GYM_SYSTEM_VERIFY_BYTES = GYM_RELEASE_BYTES
GYM_GRAPH_GATE_BYTES = GYM_RELEASE_BYTES + GYM_SYSTEM_VERIFY_BYTES
_REQUEST_BYTES = 512 * 1024
_ARTIFACT_BYTES = 12 * 1024 * 1024
_PROVIDER = "open-evals-system"
_RECEIPT_PREFIX = "system/"


def _read_policy(value: Any) -> dict:
    policy = _object(
        value,
        {
            "schema",
            "system_id",
            "binding_fingerprint",
            "output_id",
            "transport_fingerprint",
            "max_calls",
            "history_steps",
        },
    )
    if (
        policy["schema"] != POLICY_SCHEMA
        or any(
            not isinstance(policy[key], str) or not _IDENTITY.fullmatch(policy[key])
            for key in ("system_id", "output_id")
        )
        or any(
            not isinstance(policy[key], str) or not _SHA256.fullmatch(policy[key])
            for key in ("binding_fingerprint", "transport_fingerprint")
        )
        or type(policy["max_calls"]) is not int
        or not 1 <= policy["max_calls"] <= 64
        or type(policy["history_steps"]) is not int
        or not 0 <= policy["history_steps"] <= GYM_MAX_HISTORY_STEPS
    ):
        raise ArtifactError("invalid_system_gym_policy")
    return dict(policy)


def system_gym_policy_pin(value: Any) -> dict:
    policy = _read_policy(value)
    return {
        "provider": _PROVIDER,
        "model": policy["system_id"],
        "fingerprint": _hash(policy),
    }


def _request(policy: dict, observation: Observation) -> dict:
    public = {
        "step": observation.step,
        "observation": observation.value,
        "previous_reward": observation.previous_reward,
    }
    if policy["history_steps"]:
        public["history"] = [
            {
                "step": turn.step,
                "observation": turn.observation,
                "action": turn.action,
                "reward": turn.reward,
            }
            for turn in observation.history
        ]
    return {
        "systemId": policy["system_id"],
        "bindingFingerprint": policy["binding_fingerprint"],
        "caseId": "gym-step-" + _hash(public),
        "input": public,
    }


def _verified_action(
    policy: dict, request: dict, archive: bytes, system_verifier: Path, timeout: float
) -> AgentDecision:
    if not isinstance(archive, bytes) or len(archive) > _ARTIFACT_BYTES:
        raise ArtifactError("system_gym_graph_archive_invalid")
    envelope = (
        b'{"outputId":'
        + encode_artifact(policy["output_id"])
        + b',"artifact":'
        + archive
        + b"}"
    )
    receipt = _object(
        parse_artifact(
            verify_system_archive(system_verifier, timeout, "gym-action", envelope),
            _REQUEST_BYTES + 16 * 1024,
        ),
        {"verified", "fingerprint", "request", "action", "usage"},
    )
    pin = receipt["fingerprint"]
    if (
        receipt["verified"] is not True
        or not isinstance(pin, str)
        or not _SHA256.fullmatch(pin)
        or encode_artifact(receipt["request"]) != encode_artifact(request)
    ):
        raise ArtifactError("system_gym_graph_request_mismatch")
    return AgentDecision(
        _PROVIDER,
        policy["system_id"],
        _RECEIPT_PREFIX + pin,
        _copy_json(receipt["action"]),
        receipt["usage"],
    )


def system_gym_agent(
    value: Any,
    *,
    execute: Callable[[bytes], bytes],
    retain: Callable[[str, bytes], None],
    system_verifier: Path,
) -> AgentBinding:
    """Bind an operator's graph transport and retain verified bytes before acting."""
    policy = _read_policy(value)
    identity = system_gym_policy_pin(policy)
    if not callable(execute) or not callable(retain):
        raise ArtifactError("invalid_system_gym_transport_or_archive")

    @contextmanager
    def open_policy():
        calls = 0

        def choose(observation: Observation) -> AgentDecision:
            nonlocal calls
            if calls >= policy["max_calls"]:
                raise ArtifactError("system_gym_call_limit")
            expected = _request(policy, observation)
            payload = encode_episode(expected)
            if len(payload) > _REQUEST_BYTES:
                raise ArtifactError("system_gym_request_too_large")
            calls += 1
            archive = execute(payload)
            action = _verified_action(
                policy, expected, archive, system_verifier, SYSTEM_REPLAY_TIMEOUT
            )
            retain(action.request_id.removeprefix(_RECEIPT_PREFIX), archive)
            return action

        yield choose

    return AgentBinding(
        **identity, open=open_policy, history_steps=policy["history_steps"]
    )


def verify_system_gym_episode(
    value: Any, *, system_verifier: Path, deadline: float | None = None
) -> dict:
    """Prove that every recorded action came from its bound graph and public input."""
    if deadline is None:
        deadline = monotonic() + SYSTEM_REPLAY_TIMEOUT
    request = _object(
        parse_artifact(
            encode_episode(value, max_depth=GYM_EVIDENCE_DEPTH, sort_keys=False),
            GYM_SYSTEM_VERIFY_BYTES,
        ),
        {"record", "expected_fingerprint", "policy", "artifacts"},
    )
    policy = _read_policy(request["policy"])
    record = request["record"]
    inspected = inspect_gym_episode(
        {"record": record, "expected_fingerprint": request["expected_fingerprint"]}
    )
    if record["schema"] != AGENT_RECORD_SCHEMA or any(
        record["plan"]["agent"][key] != expected
        for key, expected in system_gym_policy_pin(policy).items()
    ):
        raise ArtifactError("system_gym_policy_pin_mismatch")

    steps = record["steps"]
    failure = record["agent_failure"]
    attempts = (
        [*steps, failure]
        if failure and failure["reason"] == "action_rejected"
        else steps
    )
    pins = [step["agent_receipt"]["request_id"] for step in attempts]
    if len(pins) > policy["max_calls"] or any(
        not pin.startswith(_RECEIPT_PREFIX)
        or not _SHA256.fullmatch(pin.removeprefix(_RECEIPT_PREFIX))
        for pin in pins
    ):
        raise ArtifactError("system_gym_action_coverage_mismatch")
    pins = [pin.removeprefix(_RECEIPT_PREFIX) for pin in pins]
    artifacts = _object(request["artifacts"], set(pins))

    previous, reward = record["opening"], None
    history: list[PublicTurn] = []
    for index, (turn, pin) in enumerate(zip(attempts, pins, strict=True)):
        horizon = policy["history_steps"]
        expected = _request(
            policy,
            Observation(
                index, previous, reward, tuple(history[-horizon:]) if horizon else ()
            ),
        )
        action = _verified_action(
            policy,
            expected,
            encode_episode(artifacts[pin], max_depth=45, sort_keys=False),
            system_verifier,
            deadline - monotonic(),
        )
        original = turn["agent_receipt"]
        if (
            action.request_id != original["request_id"]
            or encode_episode(action.action) != encode_episode(turn["action"])
            or action.usage != original["usage"]
        ):
            raise ArtifactError("system_gym_action_replay_mismatch")
        if index < len(steps):
            history.append(PublicTurn(index, previous, turn["action"], turn["reward"]))
            previous, reward = turn["observation"], turn["reward"]

    body = {
        "schema": VERIFICATION_SCHEMA,
        "verified": True,
        "episode_fingerprint": inspected["fingerprint"],
        "binding_fingerprint": policy["binding_fingerprint"],
        "policy_fingerprint": _hash(policy),
        "episode_decision": inspected["decision"],
        "action_artifact_fingerprints": pins,
    }
    return {**body, "fingerprint": _hash(body)}


def verify_system_gym_gate(
    value: Any, runner: GymEpisodeRunner, *, system_verifier: Path
) -> dict:
    """Replay a calibrated comparison and prove both arms ran their pinned graphs."""
    deadline = monotonic() + SYSTEM_REPLAY_TIMEOUT
    request = _object(
        parse_artifact(
            encode_episode(value, max_depth=GYM_EVIDENCE_DEPTH + 2, sort_keys=False),
            GYM_GRAPH_GATE_BYTES,
        ),
        {"comparison", "actions"},
    )
    comparison = request["comparison"]
    record = comparison.get("record") if isinstance(comparison, dict) else None
    if (
        not isinstance(record, dict)
        or record.get("schema") not in CALIBRATED_RECORD_SCHEMAS
    ):
        raise ArtifactError("graph_gym_gate_requires_calibrated_comparison")
    verified = verify_gym_release(
        comparison, runner, system_verifier=system_verifier, judgment_deadline=deadline
    )
    if {"gym_calibration_gate_failed", "gym_judgment_incomplete"}.intersection(
        record["report"]["reasons"]
    ):
        raise ArtifactError("graph_gym_gate_requires_qualified_judgments")

    actions = _object(request["actions"], {"baseline", "candidate"})
    bindings = {}
    episode_proofs = {}
    seen_actions: set[str] = set()
    for arm, episodes in comparison["sources"].items():
        by_row = {episode["plan"]["row_id"]: episode for episode in episodes}
        proofs = _object(actions[arm], set(by_row))
        episode_proofs[arm] = {}
        for row, episode in by_row.items():
            proof = _object(proofs[row], {"policy", "artifacts"})
            replay = verify_system_gym_episode(
                {
                    **proof,
                    "record": episode,
                    "expected_fingerprint": episode["fingerprint"],
                },
                system_verifier=system_verifier,
                deadline=deadline,
            )
            pins = replay["action_artifact_fingerprints"]
            if (
                not pins
                or len(set(pins)) != len(pins)
                or seen_actions.intersection(pins)
            ):
                raise ArtifactError("graph_gym_gate_requires_distinct_graph_actions")
            seen_actions.update(pins)
            binding = {
                "system_id": proof["policy"]["system_id"],
                "binding_fingerprint": replay["binding_fingerprint"],
            }
            if bindings.setdefault(arm, binding) != binding:
                raise ArtifactError("graph_gym_gate_binding_mismatch")
            episode_proofs[arm][row] = replay["fingerprint"]

    body = {
        "schema": "open-evals-graph-gym-gate-verification-v1",
        "verified": True,
        "comparison_fingerprint": verified["fingerprint"],
        "decision": verified["decision"],
        "bindings": bindings,
        "episode_proof_fingerprint": _hash(episode_proofs),
    }
    return {**body, "fingerprint": _hash(body)}
