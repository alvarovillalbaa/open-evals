"""Prove ordered variants, deterministic turns and authenticated replay parity."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import unittest
from copy import deepcopy
from dataclasses import replace
from hashlib import sha256
from pathlib import Path
from urllib.request import Request, urlopen
from wsgiref.simple_server import make_server

from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.scenario_contracts import (
    compile_scenario_instances,
    scenario_from_dict,
)
from open_evals_engine.scenario_navigator import (
    ScenarioCancelled,
    ScenarioNavigatorRunner,
)
from open_evals_engine.scripted_scenarios import (
    PLAN_SCHEMA,
    prepare_scripted_scenarios,
    replay_scripted_scenario,
    verify_scripted_scenario,
)
from open_evals_engine.worker_api import create_app

PACKAGE = Path(__file__).resolve().parents[1]
CLI = PACKAGE.parent.parent / "apps/cli/bin/open-evals.mjs"
TOKEN = "fixture-only-scripted-scenario-token"


def source() -> dict:
    return {
        "version": 1,
        "scenarios": [
            {
                "id": "receipt-check",
                "objective": "Review the supplied receipt",
                "execution": {
                    "max_user_turns": 3,
                    "max_variations": 3,
                    "prompt_composition_profile": "fixture-profile",
                },
                "simulator": {
                    "scripted_turns": ["Please check the receipt"],
                    "forced_turns": [
                        {
                            "when": {"agent_intent": "requests_reference"},
                            "message": "The reference is 42",
                        }
                    ],
                    "variant_dimensions": {
                        "z-region": ["north", "south"],
                        "a-channel": ["email", "chat"],
                    },
                    "private_facts": {"hidden_note": "fixture-private"},
                },
                "environment": {"public_context": {"amount": 40}},
                "evaluation": {
                    "eval_items": ["outcome"],
                    "expected_terminal_state": {"recorded": True},
                    "semantic_criteria": ["Acknowledges the receipt"],
                },
            }
        ],
    }


def fixture(payload: dict | None = None) -> dict:
    text = json.dumps(payload or source(), separators=(",", ":"))
    return {
        "schema": PLAN_SCHEMA,
        "suite_id": "receipts",
        "seed": 22,
        "source": {"text": text, "sha256": sha256(text.encode()).hexdigest()},
        "intent_phrases": {"requests_reference": ["receipt reference"]},
    }


def replay_request() -> dict:
    plan = fixture()
    pinned = prepare_scripted_scenarios(plan)
    return {
        "plan": plan,
        "expected_plan_fingerprint": pinned["fingerprint"],
        "case_id": pinned["cases"][0]["case_id"],
        "target_slug": "fixture-target",
        "observations": [
            {
                "input": "Please check the receipt",
                "output": "Send the receipt reference.",
                "trace": [],
            },
            {
                "input": "The reference is 42",
                "output": {
                    "text": "Recorded",
                    "objective_completed": True,
                    "observed_state": {"recorded": True},
                },
                "trace": [{"name": "read_receipt"}],
            },
        ],
    }


class ScriptedScenariosTests(unittest.TestCase):
    def test_suite_preserves_dimension_order_and_replays_halt_with_evidence(self):
        request = replay_request()
        plan = prepare_scripted_scenarios(request["plan"])
        self.assertEqual([item["seed"] for item in plan["cases"]], [22, 23, 24])
        self.assertEqual(
            len({item["instance_fingerprint"] for item in plan["cases"]}), 3
        )
        payload = source()
        dimensions = payload["scenarios"][0]["simulator"]["variant_dimensions"]
        payload["scenarios"][0]["simulator"]["variant_dimensions"] = dict(
            reversed(tuple(dimensions.items()))
        )
        self.assertNotEqual(
            prepare_scripted_scenarios(fixture(payload))["cases"], plan["cases"]
        )
        result = replay_scripted_scenario(request)
        self.assertEqual(result["run"]["status"], "objective_completed")
        self.assertEqual(result["run"]["final_state"], {"recorded": True})
        self.assertEqual(
            [turn["input"] for turn in result["run"]["turns"]],
            ["Please check the receipt", "The reference is 42"],
        )
        self.assertEqual(result["evaluation"], source()["scenarios"][0]["evaluation"])
        self.assertNotIn(b"fixture-private", encode_artifact(result))
        pin = {
            "request": request,
            "record": result,
            "expected_fingerprint": result["fingerprint"],
        }
        self.assertTrue(verify_scripted_scenario(pin)["verified"])
        changed = deepcopy(pin)
        changed["record"]["run"]["final_state"] = {}
        with self.assertRaisesRegex(ArtifactError, "scripted_scenario_replay_mismatch"):
            verify_scripted_scenario(changed)

    def test_no_turns_can_be_dropped_or_added_to_a_sealed_replay(self):
        request = replay_request()
        for observations, code in (
            (request["observations"][:1], "missing"),
            (
                request["observations"]
                + [{"input": "unplanned", "output": "unexpected", "trace": []}],
                "extra",
            ),
        ):
            with (
                self.subTest(code=code),
                self.assertRaisesRegex(
                    ArtifactError, f"{code}_scripted_scenario_observation"
                ),
            ):
                replay_scripted_scenario({**request, "observations": observations})
        mismatched = deepcopy(request)
        mismatched["observations"][1]["input"] = "A different question"
        with self.assertRaisesRegex(ArtifactError, "scripted_scenario_input_mismatch"):
            replay_scripted_scenario(mismatched)
        with self.assertRaisesRegex(
            ArtifactError, "scripted_scenario_source_pin_mismatch"
        ):
            prepare_scripted_scenarios(
                {
                    **fixture(),
                    "source": {
                        **fixture()["source"],
                        "text": fixture()["source"]["text"] + " ",
                    },
                }
            )
        with self.assertRaisesRegex(
            ArtifactError, "scripted_forced_turn_intent_unregistered"
        ):
            prepare_scripted_scenarios({**fixture(), "intent_phrases": {}})

    def test_python_runner_calls_a_target_with_scoped_context_and_cooperative_cancel(
        self,
    ):
        instance = compile_scenario_instances(
            scenario_from_dict(source()["scenarios"][0])
        )[0]
        seen = []

        def target(pair, _):
            seen.append(pair)
            self.assertEqual(
                pair.context,
                {
                    "context": {"region": "synthetic"},
                    "scenario_environment": {"amount": 40},
                },
            )
            return replace(pair, output={"objective_completed": True})

        runner = ScenarioNavigatorRunner(target_runner=target)
        result = runner.run(
            instance=instance,
            target_slug="fixture-target",
            base_context={"region": "synthetic"},
        )
        self.assertEqual((result.status, len(seen)), ("objective_completed", 1))
        with self.assertRaises(ScenarioCancelled):
            runner.run(
                instance=instance,
                target_slug="fixture-target",
                should_cancel=lambda: True,
            )
        self.assertEqual(len(seen), 1)

    def test_cli_and_authenticated_http_match_for_the_full_scripted_workflow(self):
        request = replay_request()
        record = replay_scripted_scenario(request)
        verification = {
            "request": request,
            "record": record,
            "expected_fingerprint": record["fingerprint"],
        }
        operations = [
            ("plan", request["plan"], prepare_scripted_scenarios(request["plan"])),
            ("replay", request, record),
            ("verify", verification, verify_scripted_scenario(verification)),
        ]
        env = {
            **os.environ,
            "PYTHONPATH": str(PACKAGE / "src"),
            "OPEN_EVALS_PYTHON": sys.executable,
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        with make_server("127.0.0.1", 0, create_app(TOKEN)) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                for operation, document, expected in operations:
                    encoded = encode_artifact(document)
                    cli = subprocess.run(
                        [
                            "node",
                            str(CLI),
                            "engine",
                            f"scripted-scenario-{operation}",
                            "-",
                        ],
                        input=encoded,
                        env=env,
                        capture_output=True,
                        check=True,
                        timeout=10,
                    )
                    self.assertEqual(cli.stdout, encode_artifact(expected) + b"\n")
                    url = f"http://127.0.0.1:{server.server_port}/v1/scenarios/scripted/{operation}"
                    headers = {
                        "Authorization": f"Bearer {TOKEN}",
                        "Content-Type": "application/json",
                    }
                    with urlopen(
                        Request(url, data=encoded, headers=headers), timeout=8
                    ) as http:
                        self.assertEqual((http.status, http.read()), (200, cli.stdout))
            finally:
                server.shutdown()
                thread.join(timeout=5)
