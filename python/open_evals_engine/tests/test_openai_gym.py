"""Verify a bounded OpenAI policy using synthetic Responses API replies."""

from __future__ import annotations

import os
import subprocess
import sys
import unittest
from contextlib import contextmanager
from hashlib import sha256
from pathlib import Path
from threading import Thread
from unittest.mock import MagicMock, patch
from urllib.request import Request, urlopen
from wsgiref.simple_server import WSGIRequestHandler, make_server

from test_gym_episode import ENVIRONMENTS as COUNTER_ENVIRONMENTS
from test_gym_episode import PACKAGE, TOKEN, task_plan

from open_evals_engine.artifacts import ArtifactError, parse_artifact
from open_evals_engine.gym_episode import (
    AGENT_PLAN_SCHEMA,
    GYM_RECORD_BYTES,
    AgentBinding,
    AgentDecision,
    EnvironmentBinding,
    GymEpisodeRunner,
    Observation,
    PublicTurn,
    Transition,
    encode_episode,
)
from open_evals_engine.openai_gym import openai_gym_agent
from open_evals_engine.worker_api import create_app

AGENT_ID = "fixture/openai-policy"
MEMORY_AGENT_ID = "fixture/openai-memory"
MEMORY_ENVIRONMENT_ID = "fixture/remember-a-signal"
MODEL = "fixture-responses-2026"
FIXTURE_TRANSPORT_PIN = sha256(Path(__file__).read_bytes()).hexdigest()
KEY = "fixture-token-only"


def provider_response(action="single", **overrides):
    return {
        "id": "resp-first",
        "model": MODEL,
        "status": "completed",
        "usage": {"input_tokens": 8, "output_tokens": 3},
        "output": [
            {"type": "reasoning", "summary": ["private provider detail"]},
            {
                "type": "message",
                "role": "assistant",
                "status": "completed",
                "phase": "final_answer",
                "content": [
                    {
                        "type": "output_text",
                        "text": encode_episode({"action": action}).decode(),
                    }
                ],
            },
        ],
        **overrides,
    }


def fixture_transport(raw, key):
    assert key == KEY
    payload = parse_artifact(raw, 64 * 1024)
    assert payload["store"] is False and payload["max_output_tokens"] == 64
    assert payload.keys() == {
        "model",
        "instructions",
        "store",
        "max_output_tokens",
        "input",
        "text",
    }
    output_format = payload["text"]["format"]
    assert output_format["type"] == "json_schema" and output_format["strict"] is True
    assert output_format["schema"]["properties"]["action"]["enum"] == [
        "double",
        "single",
    ]
    evidence = parse_artifact(payload["input"].encode(), 8192)
    assert evidence.keys() == {"step", "observation", "previous_reward"}
    if evidence["step"] == 0:
        assert evidence == {
            "step": 0,
            "observation": {"value": 7},
            "previous_reward": None,
        }
        return encode_episode(provider_response("single"))
    assert evidence == {
        "step": 1,
        "observation": {"value": 8},
        "previous_reward": -0.25,
    }
    return encode_episode(provider_response("double", id="resp-second"))


def policy(**overrides):
    return openai_gym_agent(
        **{
            "model": MODEL,
            "instructions": "Select single at value 7 and double at value 8.",
            "actions": {"double": 2, "single": 1},
            "max_calls": 2,
            "max_output_tokens": 64,
            "load_api_key": lambda: KEY,
            "transport": fixture_transport,
            "transport_sha256": FIXTURE_TRANSPORT_PIN,
            **overrides,
        }
    )


class SignalDoor:
    def reset(self, seed):
        self.signal = "left" if seed % 2 else "right"
        self.opened = False
        self.ready = False
        return {"signal": self.signal}

    def step(self, action):
        if not self.ready:
            if action != "advance":
                raise ValueError("Advance to the door first")
            self.ready = True
            return Transition({"door": "closed"}, -0.25, False, False)
        self.opened = action == self.signal
        return Transition(
            {"door": "open" if self.opened else "closed"},
            float(self.opened),
            True,
            False,
        )

    def assertion_state(self):
        return {"opened": self.opened}


@contextmanager
def open_signal_door(task):
    assert task == {"private_hint": "fixture secret"}
    yield SignalDoor()


def memory_transport(raw, key):
    assert key == KEY
    payload = parse_artifact(raw, 64 * 1024)
    assert payload["store"] is False
    public = parse_artifact(payload["input"].encode(), 8192)
    assert public.keys() == {"step", "observation", "previous_reward", "history"}
    assert b"fixture secret" not in raw
    if public["step"] == 0:
        assert public["history"] == []
        return encode_episode(provider_response("advance"))
    assert public["observation"] == {"door": "closed"}
    [turn] = public["history"]
    assert turn.keys() == {"step", "observation", "action", "reward"}
    assert turn["step"] == 0 and turn["action"] == "advance" and turn["reward"] == -0.25
    return encode_episode(
        provider_response(turn["observation"]["signal"], id="resp-second")
    )


ENVIRONMENTS = {
    **COUNTER_ENVIRONMENTS,
    MEMORY_ENVIRONMENT_ID: EnvironmentBinding(FIXTURE_TRANSPORT_PIN, open_signal_door),
}
AGENTS = {
    AGENT_ID: policy(),
    MEMORY_AGENT_ID: policy(
        instructions="Advance first, then remember the opening signal.",
        actions={name: name for name in ("advance", "left", "right")},
        transport=memory_transport,
        history_steps=1,
    ),
}


def agent_plan(binding=AGENTS[AGENT_ID]):
    value = task_plan()
    value.update(
        schema=AGENT_PLAN_SCHEMA, task={"goal": 10, "private_hint": "fixture secret"}
    )
    value["agent"] = {
        "id": AGENT_ID,
        "fingerprint": binding.fingerprint,
        "provider": binding.provider,
        "model": binding.model,
    }
    value["gate"]["max_agent_tokens"] = 22
    return value


def memory_plan(seed):
    binding = AGENTS[MEMORY_AGENT_ID]
    value = agent_plan(binding)
    value.update(
        episode_id=f"memory-{seed}",
        row_id=f"signal-{seed}",
        fixture={"id": MEMORY_ENVIRONMENT_ID, "fingerprint": FIXTURE_TRANSPORT_PIN},
        task={"private_hint": "fixture secret"},
        seed=seed,
        max_steps=2,
    )
    value["agent"]["id"] = MEMORY_AGENT_ID
    value["gate"]["state_equals"] = [{"path": ["opened"], "value": True}]
    return value


class QuietHandler(WSGIRequestHandler):
    def log_message(self, *args):
        pass


class OpenAIGymPolicyTests(unittest.TestCase):
    def test_history_is_pinned_and_memory_changes_the_action_for_the_same_observation(
        self,
    ):
        self.assertNotEqual(policy(history_steps=1).fingerprint, policy().fingerprint)
        for invalid in (-1, True, 17):
            with (
                self.subTest(invalid=invalid),
                self.assertRaisesRegex(ArtifactError, "invalid_openai_gym_policy"),
            ):
                policy(history_steps=invalid)
        runner = GymEpisodeRunner(ENVIRONMENTS, agents=AGENTS)
        self.assertEqual(runner.run_agent(agent_plan())["decision"], "pass")
        for seed, action in ((7, "left"), (8, "right")):
            record = runner.run_agent(memory_plan(seed))
            self.assertEqual(record["steps"][0]["observation"], {"door": "closed"})
            self.assertEqual(
                [step["action"] for step in record["steps"]], ["advance", action]
            )
            self.assertEqual(record["decision"], "pass")
            self.assertTrue(GymEpisodeRunner(ENVIRONMENTS).verify(record)["verified"])

    def test_policy_history_is_isolated_from_archived_observations(self):
        @contextmanager
        def open_policy():
            def choose(observation):
                if observation.step:
                    [prior] = observation.history
                    self.assertEqual(prior.observation, {"value": 7})
                    prior.observation["value"] = 100
                return AgentDecision(
                    "fixture",
                    "mutating-policy",
                    f"turn-{observation.step}",
                    observation.step + 1,
                    {"input_tokens": 8, "output_tokens": 3},
                )

            yield choose

        binding = AgentBinding("f" * 64, "fixture", "mutating-policy", open_policy, 1)
        record = GymEpisodeRunner(ENVIRONMENTS, agents={AGENT_ID: binding}).run_agent(
            agent_plan(binding)
        )
        self.assertEqual(record["opening"], {"value": 7})
        self.assertEqual(record["decision"], "pass")
        self.assertTrue(GymEpisodeRunner(ENVIRONMENTS).verify(record)["verified"])

    def test_history_window_and_request_size_are_enforced_before_transport(self):
        transport = MagicMock(return_value=encode_episode(provider_response()))
        load_key = MagicMock(return_value=KEY)
        binding = policy(history_steps=1, transport=transport, load_api_key=load_key)
        history = (
            PublicTurn(0, {"older": True}, 1, 0),
            PublicTurn(1, {"recent": True}, 2, 0),
        )
        with binding.open() as choose:
            choose(Observation(2, {}, 0, history))
        payload, _key = transport.call_args.args
        public = parse_artifact(
            parse_artifact(payload, 64 * 1024)["input"].encode(), 8192
        )
        self.assertEqual(
            public["history"],
            [{"step": 1, "observation": {"recent": True}, "action": 2, "reward": 0}],
        )
        transport.reset_mock()
        load_key.reset_mock()
        binding = policy(history_steps=16, transport=transport, load_api_key=load_key)
        with (
            binding.open() as choose,
            self.assertRaisesRegex(ArtifactError, "openai_gym_request_too_large"),
        ):
            choose(
                Observation(
                    10, {}, 0, tuple(PublicTurn(i, "x" * 8000, 1, 0) for i in range(10))
                )
            )
        load_key.assert_not_called()
        transport.assert_not_called()

    def test_fingerprint_freezes_catalogue_and_does_not_load_credentials(self):
        loads = []
        action = {"move": [1]}
        binding = policy(
            actions={"single": action},
            load_api_key=lambda: loads.append(True) or KEY,
            transport=lambda _raw, _key: encode_episode(provider_response()),
        )
        self.assertEqual(loads, [])
        self.assertNotEqual(
            policy(max_calls=1).fingerprint, AGENTS[AGENT_ID].fingerprint
        )
        self.assertNotEqual(
            policy(transport_sha256="a" * 64).fingerprint, AGENTS[AGENT_ID].fingerprint
        )
        action["move"].append(2)
        with binding.open() as choose:
            first = choose(Observation(0, {}, None))
            self.assertEqual(first.action, {"move": [1]})
            first.action["move"].append(3)
            self.assertEqual(choose(Observation(1, {}, 0)).action, {"move": [1]})
        self.assertEqual(loads, [True])
        invalid = agent_plan(binding)
        invalid["agent"]["fingerprint"] = "b" * 64
        with self.assertRaisesRegex(ArtifactError, "gym_agent_pin_mismatch"):
            GymEpisodeRunner(ENVIRONMENTS, agents={AGENT_ID: binding}).run_agent(
                invalid
            )
        self.assertEqual(loads, [True])

    def test_call_ceiling_and_untrusted_provider_responses_stop_before_action(self):
        calls = []

        def transport(raw, key):
            calls.append(raw)
            return fixture_transport(raw, key)

        binding = policy(max_calls=1, transport=transport)
        record = GymEpisodeRunner(ENVIRONMENTS, agents={AGENT_ID: binding}).run_agent(
            agent_plan(binding)
        )
        self.assertEqual(len(calls), 1)
        self.assertEqual([step["action"] for step in record["steps"]], [1])
        self.assertEqual(record["decision"], "infrastructure_error")
        self.assertTrue(GymEpisodeRunner(ENVIRONMENTS).verify(record)["verified"])
        for reply in (
            provider_response(model="unexpected-model"),
            provider_response(status="incomplete"),
            provider_response("undeclared"),
            provider_response(usage={"input_tokens": True, "output_tokens": 3}),
            provider_response(usage={"input_tokens": 8, "output_tokens": 65}),
            provider_response(
                output=[
                    {
                        "type": "message",
                        "role": "assistant",
                        "status": "completed",
                        "content": [{"type": "refusal", "refusal": "fixture refusal"}],
                    }
                ]
            ),
        ):
            with self.subTest(reply=reply):
                binding = policy(transport=lambda _raw, _key: encode_episode(reply))
                record = GymEpisodeRunner(
                    ENVIRONMENTS, agents={AGENT_ID: binding}
                ).run_agent(agent_plan(binding))
                self.assertEqual(record["steps"], [])
                self.assertEqual(record["decision"], "infrastructure_error")
                self.assertTrue(
                    GymEpisodeRunner(ENVIRONMENTS).verify(record)["verified"]
                )

    def test_default_transport_posts_once_to_fixed_provider_and_rejects_redirect(self):
        binding = policy(transport=None, transport_sha256=None)
        with patch("open_evals_engine.openai_gym.HTTPSConnection") as connect:
            response = MagicMock()
            response.__enter__.return_value = response
            response.status = 302
            connection = connect.return_value
            connection.getresponse.return_value = response
            with (
                binding.open() as choose,
                self.assertRaisesRegex(ArtifactError, "openai_gym_response_status"),
            ):
                choose(Observation(0, {"value": 7}, None))
            connect.assert_called_once_with("api.openai.com", timeout=20)
            args, options = connection.request.call_args
            self.assertEqual(args, ("POST", "/v1/responses"))
            self.assertEqual(options["headers"]["Authorization"], f"Bearer {KEY}")
            connection.request.assert_called_once()
            connection.close.assert_called_once()

    def test_cli_and_authenticated_http_run_adaptive_policy_then_replay_without_agent(
        self,
    ):
        plan = memory_plan(7)
        body = encode_episode(plan)
        cli_env = {
            "PYTHONPATH": os.pathsep.join(
                (str(PACKAGE / "src"), str(PACKAGE / "tests"))
            )
        }
        cli = subprocess.run(
            [
                sys.executable,
                "-P",
                "-B",
                "-m",
                "open_evals_engine",
                "gym-run-agent",
                "-",
                "--gym-registry",
                "test_openai_gym",
                "--gym-agent-registry",
                "test_openai_gym",
            ],
            input=body,
            env=cli_env,
            capture_output=True,
            check=True,
            timeout=6,
        )
        with patch.dict(os.environ, cli_env):
            app = create_app(
                TOKEN,
                gym_registry="test_openai_gym",
                gym_agent_registry="test_openai_gym",
            )
            replay_only = create_app(TOKEN, gym_registry="test_openai_gym")

        def post(target, path, evidence):
            with make_server(
                "127.0.0.1", 0, target, handler_class=QuietHandler
            ) as server:
                service = Thread(
                    target=server.serve_forever, kwargs={"poll_interval": 0.01}
                )
                service.start()
                try:
                    request = Request(
                        f"http://127.0.0.1:{server.server_port}{path}",
                        data=evidence,
                        headers={
                            "Content-Type": "application/json",
                            "Authorization": f"Bearer {TOKEN}",
                        },
                    )
                    with urlopen(request, timeout=6) as response:
                        return response.read()
                finally:
                    server.shutdown()
                    service.join(timeout=2)

        wire = post(app, "/v1/gym/agent-episodes", body)
        self.assertEqual(wire, cli.stdout)
        self.assertNotIn(b"private provider detail", wire)
        record = parse_artifact(wire, GYM_RECORD_BYTES)
        self.assertEqual(
            [step["action"] for step in record["steps"]], ["advance", "left"]
        )
        self.assertEqual(record["total_reward"], 0.75)
        self.assertEqual(record["decision"], "pass")
        replay = parse_artifact(
            post(replay_only, "/v1/gym/episodes/verify", wire), 2048
        )
        self.assertEqual(replay["fingerprint"], record["fingerprint"])
        self.assertTrue(replay["verified"])
