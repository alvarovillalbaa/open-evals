"""Exercise registered BFCL tools and replay without invoking the agent twice."""

from __future__ import annotations

import json
import subprocess
import sys
import threading
import unittest
from contextlib import contextmanager, nullcontext
from copy import deepcopy
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from wsgiref.simple_server import make_server

from open_evals_engine.artifacts import (
    ArtifactError,
    execute_plan,
    verify_record,
)
from open_evals_engine.bfcl_agentic import bfcl_agentic_inputs, prepare_bfcl_agentic
from open_evals_engine.bfcl_agentic_gym import (
    BfclAgenticGymEnvironment,
    bfcl_agentic_gym_matrix,
    prepare_bfcl_agentic_gym_plan,
)
from open_evals_engine.bfcl_gym import BfclTool
from open_evals_engine.gym_episode import (
    AgentBinding,
    AgentDecision,
    EnvironmentBinding,
    GymEpisodeRunner,
    encode_episode,
)
from open_evals_engine.worker_api import create_app
from test_bfcl import QuietHandler, _file
from test_bfcl_agentic import _pin, request_fixture

FIXTURE = {"id": "bfcl/agentic", "fingerprint": "a" * 64}
AGENT = {
    "id": "fixture/policy",
    "fingerprint": "b" * 64,
    "provider": "local",
    "model": "scripted",
}
POLICY_CALLS = []


def build_source(category):
    request = request_fixture(category)
    questions = [json.loads(line) for line in request["questions"]["text"].splitlines()]
    for question, name in zip(questions, ("north", "south"), strict=True):
        question["question"][0][0]["content"] = f"Find {name}."
    request["questions"] = _file(questions)
    if category == "memory":
        warmups = [
            json.loads(line)
            for line in request["memory_prerequisites"]["customer"]["text"].splitlines()
        ]
        for session, statement in zip(
            warmups, ("north=Old Hall", "north=NE Hall"), strict=True
        ):
            session["question"] = [[{"role": "user", "content": statement}]]
        request["memory_prerequisites"]["customer"] = _file(warmups)
    return prepare_bfcl_agentic(request)


INPUTS = {
    inputs["source_fingerprint"]: inputs
    for inputs in [
        bfcl_agentic_inputs(_pin(build_source(category)))
        for category in ("web_search", "memory")
    ]
}


def _open_tools(seed, material):
    assert seed == 7
    preparation = material["memory_preparation"]
    locations = {}
    if preparation is None:
        name = "lookup_web"
        locations["north"] = "NE Hall"
    else:
        name = "lookup_memory"
        for session in preparation["sessions"]:
            for turn in session["question"]:
                for message in turn:
                    key, value = message["content"].split("=", 1)
                    locations[key] = value

    def lookup(args, kwargs):
        assert not kwargs
        return locations.pop(args[0], "No result")

    return {name: BfclTool({"name": name}, lookup)}


def _open_fixture(task):
    return nullcontext(
        BfclAgenticGymEnvironment(
            INPUTS[task["bfcl_source_fingerprint"]], task, _open_tools
        )
    )


@contextmanager
def _open_policy():
    def act(observation):
        POLICY_CALLS.append(observation.step)
        current = observation.value
        if current["kind"] == "prompt":
            assert set(current) == {"kind", "messages", "tools"}
            name = (
                current["messages"][0]["content"]
                .removeprefix("Find ")
                .removesuffix(".")
            )
            action = {
                "calls": [
                    {"name": current["tools"][0]["name"], "args": [name], "kwargs": {}}
                ]
            }
        else:
            action = {"final_message": current["responses"][0]}
        return AgentDecision(
            "local",
            "scripted",
            f"fixture-{observation.step}",
            action,
            {"input_tokens": 2, "output_tokens": 1},
        )

    yield act


ENVIRONMENTS = {
    FIXTURE["id"]: EnvironmentBinding(FIXTURE["fingerprint"], _open_fixture)
}
AGENTS = {
    AGENT["id"]: AgentBinding(AGENT["fingerprint"], "local", "scripted", _open_policy)
}


def plan_request(source, row_id):
    return {
        **_pin(source),
        "row_id": row_id,
        "episode_id": f"bfcl-episode-{row_id}",
        "fixture": FIXTURE,
        "agent": AGENT,
        "seed": 7,
        "max_steps": 4,
        "stop_policy": {"max_agent_tokens": 12},
    }


def _case(record):
    return {
        "row_id": record["plan"]["row_id"],
        "observed": {
            "text": encode_episode(record).decode("utf-8"),
            "expected_fingerprint": record["fingerprint"],
        },
    }


def matrix_request(source, records):
    return {
        **_pin(source),
        "fixture": FIXTURE,
        "agent": AGENT,
        "dataset": "bfcl-agentic-registered",
        "eval_set": "agentic-final-answer",
        "threshold": 50,
        "cases": [_case(record) for record in records],
    }


class BfclAgenticGymTests(unittest.TestCase):
    def test_replay_two_categories_without_rerunning_the_agent(self):
        runner = GymEpisodeRunner(ENVIRONMENTS, agents=AGENTS)
        replay = GymEpisodeRunner(ENVIRONMENTS)
        for category in ("web_search", "memory"):
            with self.subTest(category=category):
                source = build_source(category)
                plans = [
                    prepare_bfcl_agentic_gym_plan(plan_request(source, row["row_id"]))
                    for row in source["rows"]
                ]
                records = [runner.run_agent(plan) for plan in plans]
                self.assertEqual(
                    [record["end"] for record in records], ["terminated", "terminated"]
                )
                self.assertEqual(
                    [
                        record["steps"][0]["observation"]["responses"]
                        for record in records
                    ],
                    [["NE Hall"], ["No result"]],
                )
                before = list(POLICY_CALLS)
                request = matrix_request(source, records)
                matrix = bfcl_agentic_gym_matrix(request, replay)
                self.assertEqual(POLICY_CALLS, before)
                reverse = {**request, "cases": list(reversed(request["cases"]))}
                self.assertEqual(matrix, bfcl_agentic_gym_matrix(reverse, replay))
                self.assertEqual(
                    [
                        row["observation_provenance"][
                            "bfcl_gym_observed_episode_fingerprint"
                        ]
                        for row in matrix["rows"]
                    ],
                    [item["fingerprint"] for item in records],
                )
                report = execute_plan(matrix)
                self.assertEqual(
                    [result["passed"] for result in report["results"]], [True, False]
                )
                self.assertTrue(verify_record(report)["verified"])

    def test_pin_checks_and_nondeterministic_fixture_rejection(self):
        source = build_source("memory")
        plans = [
            prepare_bfcl_agentic_gym_plan(plan_request(source, row["row_id"]))
            for row in source["rows"]
        ]
        runner = GymEpisodeRunner(ENVIRONMENTS, agents=AGENTS)
        request = matrix_request(source, [runner.run_agent(plan) for plan in plans])
        for edit in ("pin", "row", "agent"):
            with self.subTest(edit=edit), self.assertRaises(ArtifactError):
                changed = deepcopy(request)
                if edit == "pin":
                    changed["cases"][0]["observed"]["expected_fingerprint"] = "0" * 64
                elif edit == "row":
                    changed["cases"][1] = changed["cases"][0]
                else:
                    changed["agent"]["model"] = "other-model"
                bfcl_agentic_gym_matrix(changed, runner)

        inputs = deepcopy(INPUTS[source["fingerprint"]])
        inputs["memory_prerequisites"]["customer"]["sessions"].reverse()
        with self.assertRaisesRegex(
            ArtifactError, "bfcl_agentic_gym_input_pin_mismatch"
        ):
            BfclAgenticGymEnvironment(inputs, plans[0]["task"], _open_tools)

        def changed_fixture(task):
            return nullcontext(
                BfclAgenticGymEnvironment(
                    INPUTS[source["fingerprint"]],
                    task,
                    lambda seed, material: {
                        "lookup_memory": BfclTool(
                            {"name": "lookup_memory"}, lambda *_: "Changed"
                        )
                    },
                )
            )

        with self.assertRaisesRegex(ArtifactError, "gym_record_replay_mismatch"):
            bfcl_agentic_gym_matrix(
                request,
                GymEpisodeRunner(
                    {
                        FIXTURE["id"]: EnvironmentBinding(
                            FIXTURE["fingerprint"], changed_fixture
                        )
                    }
                ),
            )

    def test_token_stop_keeps_chat_but_a_rejected_action_fails_the_case(self):
        source = build_source("web_search")
        requests = [plan_request(source, row["row_id"]) for row in source["rows"]]
        requests[0]["stop_policy"] = {"max_agent_tokens": 3}
        plans = [prepare_bfcl_agentic_gym_plan(request) for request in requests]
        actions = [
            {"message": "NE Hall"},
            {"calls": [{"name": "unregistered_tool", "args": [], "kwargs": {}}]},
        ]

        def act(observation):
            return AgentDecision(
                "local",
                "scripted",
                f"limit-{observation.step}",
                actions[observation.step],
                {"input_tokens": 2, "output_tokens": 1},
            )

        runner = GymEpisodeRunner(
            ENVIRONMENTS,
            agents={
                AGENT["id"]: AgentBinding(
                    AGENT["fingerprint"], "local", "scripted", lambda: nullcontext(act)
                )
            },
        )
        records = [runner.run_agent(plan) for plan in plans]
        self.assertEqual(
            [record["end"] for record in records],
            ["token_budget_exhausted", "action_rejected"],
        )
        matrix = bfcl_agentic_gym_matrix(
            matrix_request(source, records), GymEpisodeRunner(ENVIRONMENTS)
        )
        report = execute_plan(matrix)
        self.assertEqual(
            [result["passed"] for result in report["results"]], [True, False]
        )
        self.assertTrue(verify_record(report)["verified"])

    def test_cli_and_authenticated_worker_with_and_without_agent_registry(self):
        module = "test_bfcl_agentic_gym"
        token = "open-evals-bfcl-agentic-gym-token"
        routes = "/v1/imports/bfcl/agentic/gym"
        with (
            make_server(
                "127.0.0.1",
                0,
                create_app(token, gym_registry=module, gym_agent_registry=module),
                handler_class=QuietHandler,
            ) as active,
            make_server(
                "127.0.0.1",
                0,
                create_app(token, gym_registry=module),
                handler_class=QuietHandler,
            ) as replay,
        ):
            threads = [
                threading.Thread(target=server.serve_forever)
                for server in (active, replay)
            ]
            for thread in threads:
                thread.start()

            def post(port, path, value):
                request = Request(
                    f"http://127.0.0.1:{port}{path}",
                    data=encode_episode(value),
                    headers={
                        "Authorization": f"Bearer {token}",
                        "Content-Type": "application/json",
                    },
                )
                with urlopen(request, timeout=15) as response:
                    return json.load(response)

            def agree(command, port, path, value, *flags):
                proc = subprocess.run(
                    [
                        sys.executable,
                        "-B",
                        "-m",
                        "open_evals_engine",
                        command,
                        "-",
                        *flags,
                    ],
                    input=encode_episode(value),
                    capture_output=True,
                    timeout=15,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr)
                result = json.loads(proc.stdout)
                self.assertEqual(result, post(port, path, value))
                return result

            try:
                source = build_source("memory")
                environment = ("--gym-registry", module)
                records = []
                for row in source["rows"]:
                    plan = agree(
                        "bfcl-agentic-gym-plan",
                        active.server_port,
                        routes + "/plan",
                        plan_request(source, row["row_id"]),
                    )
                    records.append(
                        agree(
                            "gym-run-agent",
                            active.server_port,
                            "/v1/gym/agent-episodes",
                            plan,
                            *environment,
                            "--gym-agent-registry",
                            module,
                        )
                    )
                with self.assertRaises(HTTPError) as denied:
                    post(replay.server_port, "/v1/gym/agent-episodes", plan)
                self.assertEqual(denied.exception.code, 404)
                matrix = agree(
                    "bfcl-agentic-gym-matrix",
                    replay.server_port,
                    routes + "/matrix",
                    matrix_request(source, records),
                    *environment,
                )
                run = agree("run", replay.server_port, "/v1/runs", matrix)
                self.assertTrue(
                    agree("verify", replay.server_port, "/v1/runs/verify", run)[
                        "verified"
                    ]
                )
            finally:
                for server, thread in zip((active, replay), threads, strict=True):
                    server.shutdown()
                    thread.join()
