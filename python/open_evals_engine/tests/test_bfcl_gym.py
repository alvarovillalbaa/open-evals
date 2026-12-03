"""Run a BFCL scenario through the real gym and bind its replayed episodes."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import unittest
from contextlib import contextmanager
from copy import deepcopy
from hashlib import sha256
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from wsgiref.simple_server import make_server

from open_evals_engine.artifacts import (
    ArtifactError,
    encode_artifact,
    execute_plan,
    verify_record,
)
from open_evals_engine.bfcl_gym import BfclGymEnvironment, BfclTool
from open_evals_engine.bfcl_gym_replay import (
    bfcl_gym_matrix,
    prepare_bfcl_gym_reference,
)
from open_evals_engine.bfcl_multiturn import prepare_bfcl_multiturn
from open_evals_engine.gym_episode import (
    AGENT_PLAN_SCHEMA,
    AgentBinding,
    AgentDecision,
    EnvironmentBinding,
    GymEpisodeRunner,
    encode_episode,
)
from open_evals_engine.worker_api import create_app
from test_bfcl import QuietHandler, _file
from test_bfcl_multiturn import _question_inputs

_FIXTURE = {"id": "bfcl-room-queue", "fingerprint": "b" * 64}
_AGENT = {
    "id": "room-policy",
    "fingerprint": "c" * 64,
    "provider": "fixture",
    "model": "room-model",
}


def _source():
    return prepare_bfcl_multiturn(_question_inputs())


def _call(name, *args):
    return {"name": name, "args": list(args), "kwargs": {}}


@contextmanager
def _open_fixture(task):
    source = _source()
    row = next(row for row in source["rows"] if row["row_id"] == task["row_id"])
    assert task["bfcl_source_fingerprint"] == source["fingerprint"]
    assert (
        task["bfcl_question_sha256"]
        == sha256(row["question_json"].encode()).hexdigest()
    )
    question = json.loads(row["question_json"])
    state = {}

    def reset(seed):
        state["room"] = seed

    def find(_args, _kwargs):
        return "occupied"

    def lookup(args, _kwargs):
        return f"room-{args[0]}"

    def move(args, _kwargs):
        state["room"] = args[0]
        return "moved"

    def tools_at(turn):
        choices = {"find": find, "lookup": lookup}
        if str(turn) not in question["missed_function"]:
            choices["move"] = move
        return {
            name: BfclTool({"name": name}, invoke) for name, invoke in choices.items()
        }

    def digest_state():
        return {
            "RoomQueue": {"room": sha256(encode_artifact(state["room"])).hexdigest()}
        }

    yield BfclGymEnvironment(
        question["question"],
        reset_simulator=reset,
        tools_at=tools_at,
        state_digests=digest_state,
    )


ENVIRONMENTS = {
    _FIXTURE["id"]: EnvironmentBinding(_FIXTURE["fingerprint"], _open_fixture)
}


def _plan_input(source, row_id):
    return {
        "source": source,
        "expected_fingerprint": source["fingerprint"],
        "fixture": _FIXTURE,
        "row_id": row_id,
        "seed": 42,
        "max_steps": 10,
    }


def _archived(record):
    return {
        "text": encode_episode(record).decode("utf-8"),
        "expected_fingerprint": record["fingerprint"],
    }


def _pair_fixture():
    source = _source()
    agent_calls = []

    @contextmanager
    def open_agent():
        actions = iter(
            [
                {"calls": [_call("lookup", 5)]},
                {"calls": [_call("find", 5)]},
                {"end_turn": True},
                {"end_turn": True},
                {"calls": [_call("move", 5)]},
                {"end_turn": True},
            ]
        )

        def select(observation):
            agent_calls.append(observation.value)
            return AgentDecision(
                "fixture", "room-model", f"request-{observation.step}", next(actions)
            )

        yield select

    runner = GymEpisodeRunner(
        ENVIRONMENTS,
        agents={
            _AGENT["id"]: AgentBinding(
                _AGENT["fingerprint"], "fixture", "room-model", open_agent
            )
        },
    )
    pairs = []
    requests = []
    for index, row in enumerate(source["rows"]):
        prep = _plan_input(source, row["row_id"])
        requests.append(prep)
        reference_request = prepare_bfcl_gym_reference(prep)
        reference = runner.run_actions(reference_request)
        observed_plan = {**reference_request["plan"], "episode_id": f"observed-{index}"}
        if index == 0:
            observed = runner.run_agent(
                {**observed_plan, "schema": AGENT_PLAN_SCHEMA, "agent": _AGENT}
            )
        else:
            changed = deepcopy(reference_request["actions"])
            changed[-2] = {"calls": [_call("move", 8)]}
            observed = runner.run_actions({"plan": observed_plan, "actions": changed})
        pairs.append(
            {
                "row_id": row["row_id"],
                "reference": _archived(reference),
                "observed": _archived(observed),
            }
        )
    request = {
        "source": source,
        "expected_fingerprint": source["fingerprint"],
        "fixture": _FIXTURE,
        "dataset": "bfcl-v4",
        "eval_set": "room-trajectories",
        "threshold": 50,
        "cases": pairs,
    }
    return runner, request, requests, agent_calls


class BfclGymTests(unittest.TestCase):
    def test_replays_reference_and_agent_without_calling_the_agent_again(self):
        runner, request, _, agent_calls = _pair_fixture()
        matrix = bfcl_gym_matrix(request, runner)
        self.assertEqual(len(agent_calls), 6)
        self.assertNotIn(
            b"bfcl_multi_turn", encode_episode({"agent_observations": agent_calls})
        )
        self.assertEqual(
            [item["name"] for item in agent_calls[3]["tools"]], ["find", "lookup"]
        )
        self.assertEqual(
            matrix,
            bfcl_gym_matrix({**request, "cases": request["cases"][::-1]}, runner),
        )
        self.assertEqual(len(agent_calls), 6)
        run = execute_plan(matrix)
        self.assertEqual([row["passed"] for row in run["results"]], [True, False])
        self.assertEqual(
            run["results"][1]["annotation"], "bfcl_multi_turn_state_mismatch:2"
        )
        self.assertTrue(verify_record(run)["verified"])
        metadata = matrix["rows"][0]["metadata"]
        self.assertEqual(
            metadata["bfcl_gym_observed_episode_fingerprint"],
            request["cases"][0]["observed"]["expected_fingerprint"],
        )

    def test_rejects_reference_calls_changed_to_an_equally_long_sequence(self):
        runner, request, plans, _ = _pair_fixture()
        proposed = prepare_bfcl_gym_reference(plans[0])
        proposed["actions"][0]["calls"].reverse()
        altered = deepcopy(request)
        altered["cases"][0]["reference"] = _archived(runner.run_actions(proposed))
        with self.assertRaisesRegex(ArtifactError, "reference_episode_mismatch"):
            bfcl_gym_matrix(altered, runner)
        altered = deepcopy(request)
        proposed = prepare_bfcl_gym_reference({**plans[0], "seed": 7})
        altered["cases"][0]["observed"] = _archived(runner.run_actions(proposed))
        with self.assertRaisesRegex(ArtifactError, "episode_instrument_mismatch"):
            bfcl_gym_matrix(altered, runner)
        altered = deepcopy(request)
        observed = json.loads(altered["cases"][0]["observed"]["text"])
        observed.pop("fingerprint")
        observed["final_state"]["bfcl_multi_turn"]["turns"][0]["state"]["RoomQueue"][
            "room"
        ] = "e" * 64
        observed["fingerprint"] = sha256(encode_episode(observed)).hexdigest()
        altered["cases"][0]["observed"] = _archived(observed)
        with self.assertRaisesRegex(ArtifactError, "gym_record_replay_mismatch"):
            bfcl_gym_matrix(altered, runner)

    def test_rejects_unavailable_tools_and_never_evaluates_reference_expressions(self):
        source = _source()
        prep = _plan_input(source, source["rows"][0]["row_id"])
        proposed = prepare_bfcl_gym_reference(prep)
        with _open_fixture(proposed["plan"]["task"]) as fixture:
            fixture.reset(42)
            with self.assertRaisesRegex(ValueError, "tool_unavailable"):
                fixture.step({"calls": [_call("move", 5), _call("missing")]})
            fixture.step({"end_turn": True})
            capture = fixture.assertion_state()["bfcl_multi_turn"]["turns"][0]
            self.assertEqual(capture["steps"], [])
            self.assertEqual(
                capture["state"]["RoomQueue"]["room"], sha256(b"42").hexdigest()
            )
        inputs = _question_inputs()
        answers = [json.loads(line) for line in inputs["answers"]["text"].splitlines()]
        for row in answers:
            row["ground_truth"][0][0] = "find(lookup(5))"
        source = prepare_bfcl_multiturn({**inputs, "answers": _file(answers)})
        with self.assertRaisesRegex(
            ArtifactError, "invalid_bfcl_gym_literal_reference_call"
        ):
            prepare_bfcl_gym_reference(_plan_input(source, source["rows"][0]["row_id"]))

    def test_public_cli_matches_worker_and_matrix_requires_registered_fixture(self):
        _, value, plans, _ = _pair_fixture()
        token = "open-evals-bfcl-gym-replay-fixture-token"
        test_path = str(Path(__file__).resolve().parent)
        with patch.dict(
            os.environ,
            {
                "PYTHONPATH": os.pathsep.join(
                    [test_path, os.environ.get("PYTHONPATH", "")]
                )
            },
        ):
            with make_server(
                "127.0.0.1",
                0,
                create_app(token, gym_registry="test_bfcl_gym"),
                handler_class=QuietHandler,
            ) as service:
                thread = threading.Thread(target=service.serve_forever)
                thread.start()
                try:

                    def agree(command, path, data, *args):
                        raw = encode_artifact(data)
                        cli = subprocess.run(
                            [
                                sys.executable,
                                "-B",
                                "-m",
                                "open_evals_engine",
                                command,
                                "-",
                                *args,
                            ],
                            input=raw,
                            capture_output=True,
                            timeout=15,
                            check=True,
                        )
                        req = Request(
                            f"http://127.0.0.1:{service.server_port}{path}",
                            data=raw,
                            headers={
                                "Content-Type": "application/json",
                                "Authorization": f"Bearer {token}",
                            },
                        )
                        with urlopen(req, timeout=15) as reply:
                            self.assertEqual(reply.read(), cli.stdout)
                        return json.loads(cli.stdout)

                    root = "/v1/imports/bfcl/multi-turn/gym"
                    reference = agree(
                        "bfcl-multiturn-gym-plan", root + "/plan", plans[0]
                    )
                    self.assertEqual(
                        reference["plan"],
                        json.loads(value["cases"][0]["reference"]["text"])["plan"],
                    )
                    matrix = agree(
                        "bfcl-multiturn-gym-matrix",
                        root + "/matrix",
                        value,
                        "--gym-registry",
                        "test_bfcl_gym",
                    )
                    run = agree("run", "/v1/runs", matrix)
                    self.assertTrue(agree("verify", "/v1/runs/verify", run)["verified"])
                finally:
                    service.shutdown()
                    thread.join()

        with make_server(
            "127.0.0.1", 0, create_app(token), handler_class=QuietHandler
        ) as unconfigured:
            thread = threading.Thread(target=unconfigured.serve_forever)
            thread.start()
            try:
                req = Request(
                    f"http://127.0.0.1:{unconfigured.server_port}/v1/imports/bfcl/multi-turn/gym/matrix",
                    data=encode_artifact(value),
                    headers={
                        "Content-Type": "application/json",
                        "Authorization": f"Bearer {token}",
                    },
                )
                with self.assertRaises(HTTPError) as denied:
                    urlopen(req, timeout=10)
                self.assertEqual(denied.exception.code, 404)
            finally:
                unconfigured.shutdown()
                thread.join()
