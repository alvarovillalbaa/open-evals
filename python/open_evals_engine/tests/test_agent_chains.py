"""Grade a sealed archive of an ordered chain through the existing engine."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import unittest
from copy import deepcopy
from pathlib import Path
from threading import Thread
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from wsgiref.simple_server import WSGIRequestHandler, make_server

from open_evals_engine.agent_chains import (
    MATRIX_SCHEMA,
    PLAN_SCHEMA,
    chain_trace_events,
    plan_agent_chain,
    prepare_agent_chain_matrix,
    replay_agent_chain,
    verify_agent_chain_matrix,
)
from open_evals_engine.artifacts import ArtifactError, encode_artifact, execute_plan
from open_evals_engine.worker_api import create_app

PACKAGE = Path(__file__).resolve().parents[1]
CLI = PACKAGE.parent.parent / "apps" / "cli" / "bin" / "open-evals.mjs"
TOKEN = "agent-chain-local-fixture-token-only"
REQUEST = {
    "schema": PLAN_SCHEMA,
    "row_id": "support-chain",
    "input": {"content": "¿Cuál es el estado?"},
    "agents": ["lookup", "review", "write"],
}
OBSERVATIONS = [
    {
        "step": index,
        "agent_id": agent,
        "input": prompt,
        "output": output,
        "status": status,
        "conversation_id": f"fixture-{index}",
    }
    for index, (agent, prompt, output, status) in enumerate(
        [
            ("lookup", "¿Cuál es el estado?", "En trámite", "succeeded"),
            ("review", "En trámite", None, "suspended"),
            ("write", "En trámite", "El caso sigue abierto.", "succeeded"),
        ]
    )
]


def replay_request(plan):
    return {
        "plan": plan,
        "expected_plan_fingerprint": plan["fingerprint"],
        "observations": OBSERVATIONS,
    }


def matrix_request(case):
    return {
        "schema": "open-evals-engine-plan-v1",
        "dataset": "chain-fixtures",
        "dataset_kind": "synthetic_seed",
        "eval_set": "ordered-chain",
        "threshold": 100,
        "evaluators": [
            {
                "name": "begin-to-end",
                "metric_id": "trajectory_tool_sequence",
                "threshold": 100,
                "critical": True,
                "params": {
                    "trace": "$trace",
                    "expected": ["agent:lookup", "agent:review", "agent:write"],
                    "strict": True,
                },
            }
        ],
        "rows": [case],
    }


def bound_matrix_request(source, replay):
    matrix = matrix_request(replay["case"])
    del matrix["rows"]
    return {
        "schema": MATRIX_SCHEMA,
        "matrix": matrix,
        "chains": [
            {"source": source, "expected_replay_fingerprint": replay["fingerprint"]}
        ],
    }


class AgentChainTests(unittest.TestCase):
    def test_replay_keeps_empty_intermediate_status_and_feeds_trajectory_metric(self):
        record = replay_agent_chain(replay_request(plan_agent_chain(REQUEST)))
        case = record["case"]
        self.assertEqual(case["output"], "El caso sigue abierto.")
        self.assertEqual(case["trace"][1]["status"], "suspended")
        self.assertIsNone(case["trace"][1]["output"])
        self.assertEqual(case["trace"][2]["input"], "En trámite")
        self.assertEqual(execute_plan(matrix_request(case))["decision"], "pass")
        changed = {**case, "trace": list(reversed(case["trace"]))}
        self.assertNotEqual(execute_plan(matrix_request(changed))["decision"], "pass")

    def test_unlinked_or_incomplete_observations_do_not_become_cases(self):
        plan = plan_agent_chain(REQUEST)
        value = replay_request(plan)
        with self.assertRaisesRegex(ArtifactError, "agent_chain_plan_pin_mismatch"):
            replay_agent_chain({**value, "expected_plan_fingerprint": "0" * 64})
        with self.assertRaisesRegex(
            ArtifactError, "agent_chain_observation_count_mismatch"
        ):
            replay_agent_chain({**value, "observations": OBSERVATIONS[:-1]})
        for position, patch_values in (
            (0, {"step": False}),
            (1, {"agent_id": "other"}),
            (2, {"input": ""}),
        ):
            changed = deepcopy(OBSERVATIONS)
            changed[position].update(patch_values)
            with self.subTest(change=patch_values):
                with self.assertRaisesRegex(
                    ArtifactError, "agent_chain_observation_link_mismatch"
                ):
                    replay_agent_chain({**value, "observations": changed})
        with self.assertRaisesRegex(ArtifactError, "agent_chain_input_empty"):
            plan_agent_chain({**REQUEST, "input": {"unrecognized": "not text"}})

    def test_runtime_trace_projection_keeps_delegations_and_tool_arguments(self):
        events = chain_trace_events(
            {
                "subagents": [
                    {"name": "route", "subagent_type": "handoff", "status": "failed"}
                ],
                "handoff_chain": ["route", "later", "route"],
                "tool_calls": [
                    {"tool_name": "lookup", "parameters": {"field": "status"}}
                ],
            }
        )
        self.assertEqual(
            [event["name"] for event in events],
            ["handoff:route", "handoff:later", "lookup"],
        )
        self.assertEqual(events[0]["status"], "failed")
        self.assertEqual(events[-1]["arguments"], {"field": "status"})

    def test_matrix_binding_rejects_changed_sources_and_injected_rows(self):
        source = replay_request(plan_agent_chain(REQUEST))
        replay = replay_agent_chain(source)
        request = bound_matrix_request(source, replay)
        edited = deepcopy(request)
        edited["chains"][0]["source"]["observations"][-1]["output"] = "Edited reply"
        with self.assertRaisesRegex(ArtifactError, "agent_chain_replay_pin_mismatch"):
            prepare_agent_chain_matrix(edited)
        with self.assertRaisesRegex(
            ArtifactError, "agent_chain_matrix_requires_rowless_template"
        ):
            prepare_agent_chain_matrix(
                {**request, "matrix": matrix_request(replay["case"])}
            )
        with self.assertRaisesRegex(
            ArtifactError, "duplicate_evaluator_or_row_identity"
        ):
            prepare_agent_chain_matrix({**request, "chains": request["chains"] * 2})

    def test_matrix_verification_binds_the_cohort_and_native_decision(self):
        source = replay_request(plan_agent_chain(REQUEST))
        replay = replay_agent_chain(source)
        request = bound_matrix_request(source, replay)
        second_plan = plan_agent_chain(
            {**REQUEST, "row_id": "short-chain", "agents": ["lookup"]}
        )
        second_source = {
            **replay_request(second_plan),
            "observations": OBSERVATIONS[:1],
        }
        second_replay = replay_agent_chain(second_source)
        request["chains"].append(
            {
                "source": second_source,
                "expected_replay_fingerprint": second_replay["fingerprint"],
                "expected": "En trámite",
            }
        )
        bound = prepare_agent_chain_matrix(request)
        record = execute_plan(bound["plan"])
        self.assertEqual(record["decision"], "hard_fail")
        self.assertEqual(record["plan"]["rows"][1]["expected"], "En trámite")
        self.assertEqual(
            record["plan"]["rows"][1]["observation_provenance"]["replay_fingerprint"],
            second_replay["fingerprint"],
        )
        proof = {
            "request": request,
            "record": record,
            "expected_record_fingerprint": record["fingerprint"],
        }
        self.assertEqual(
            verify_agent_chain_matrix(proof),
            {
                "verified": True,
                "fingerprint": record["fingerprint"],
                "decision": "hard_fail",
                "scope": "archived_observations",
                "plan_fingerprint": bound["plan_fingerprint"],
            },
        )
        smaller = {**request, "chains": request["chains"][:1]}
        with self.assertRaisesRegex(ArtifactError, "agent_chain_matrix_plan_mismatch"):
            verify_agent_chain_matrix({**proof, "request": smaller})
        with self.assertRaisesRegex(
            ArtifactError, "agent_chain_matrix_record_pin_mismatch"
        ):
            verify_agent_chain_matrix(
                {**proof, "expected_record_fingerprint": "0" * 64}
            )
        edited = {**record, "decision": "pass"}
        with self.assertRaisesRegex(ArtifactError, "record_replay_mismatch"):
            verify_agent_chain_matrix({**proof, "record": edited})

    def test_cli_and_loopback_worker_return_identical_graded_chain_evidence(self):
        root = str(PACKAGE / "src")
        environment = {
            "PATH": os.environ["PATH"],
            "PYTHONPATH": root,
            "OPEN_EVALS_PYTHON": sys.executable,
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        with patch.dict(os.environ, {"PYTHONPATH": root}):
            app = create_app(TOKEN)

        class Handler(WSGIRequestHandler):
            def log_message(self, *_args):
                pass

        with make_server("127.0.0.1", 0, app, handler_class=Handler) as server:
            base = f"http://127.0.0.1:{server.server_port}"
            thread = Thread(target=server.serve_forever)
            thread.start()

            def dual(command, path, request):
                raw = encode_artifact(request)
                cli = subprocess.run(
                    ["node", str(CLI), "engine", command, "-"],
                    env=environment,
                    input=raw,
                    capture_output=True,
                    timeout=8,
                    check=True,
                )
                with urlopen(
                    Request(
                        base + path,
                        data=raw,
                        headers={
                            "Content-Type": "application/json",
                            "Authorization": f"Bearer {TOKEN}",
                        },
                    ),
                    timeout=8,
                ) as response:
                    self.assertEqual(response.status, 200)
                    self.assertEqual(response.read(), cli.stdout)
                return json.loads(cli.stdout)

            try:
                plan = dual("agent-chain-plan", "/v1/agent-chains/plan", REQUEST)
                replay = dual(
                    "agent-chain-replay",
                    "/v1/agent-chains/replay",
                    replay_request(plan),
                )
                result = dual("run", "/v1/runs", matrix_request(replay["case"]))
                self.assertEqual(result["decision"], "pass")
                selection = bound_matrix_request(replay_request(plan), replay)
                matrix = dual(
                    "agent-chain-matrix", "/v1/agent-chains/matrix", selection
                )
                run = dual("run", "/v1/runs", matrix["plan"])
                proof = {
                    "request": selection,
                    "record": run,
                    "expected_record_fingerprint": run["fingerprint"],
                }
                receipt = dual(
                    "agent-chain-matrix-verify", "/v1/agent-chains/matrix/verify", proof
                )
                self.assertEqual(receipt["fingerprint"], run["fingerprint"])
                self.assertEqual(receipt["scope"], "archived_observations")
                with self.assertRaises(HTTPError) as denied:
                    urlopen(
                        Request(
                            base + "/v1/agent-chains/matrix",
                            data=encode_artifact(selection),
                            headers={"Content-Type": "application/json"},
                        ),
                        timeout=8,
                    )
                self.assertEqual(denied.exception.code, 401)
            finally:
                server.shutdown()
                thread.join()


if __name__ == "__main__":
    unittest.main()
