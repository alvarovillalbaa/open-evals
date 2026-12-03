"""Compose deterministic matrices without hiding agent or dataset failures."""

import json
import os
import subprocess
import sys
import unittest
from copy import deepcopy
from hashlib import sha256
from threading import Thread
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from wsgiref.simple_server import make_server

from open_evals_engine.artifacts import (
    PINNED_PLAN_SCHEMA,
    ArtifactError,
    encode_artifact,
    execute_plan,
    validate_evaluators,
)
from open_evals_engine.promptfoo import import_promptfoo
from open_evals_engine.suites import (
    PLAN_SCHEMA,
    SOURCE_PLAN_SCHEMA,
    execute_source_suite,
    execute_suite,
    verify_source_suite,
    verify_suite,
)
from open_evals_engine.worker_api import create_app
from test_artifacts import BATCHED_PLAN, PACKAGE, TOKEN, QuietHandler


def suite_fixture():
    def matrix(agent, dataset, output="approved"):
        return {
            "schema": "open-evals-engine-plan-v1",
            "dataset": dataset,
            "dataset_kind": "synthetic_seed",
            "eval_set": agent,
            "threshold": 80,
            "evaluators": [
                {"name": "reference", "metric_id": "rouge_l", "threshold": 90}
            ],
            "rows": [
                {
                    "row_id": "review",
                    "input": "Check the record",
                    "output": output,
                    "expected": "approved",
                }
            ],
        }

    def agent(name, risk, datasets):
        return {
            "id": name,
            "risk_profile": risk,
            "eval_set_threshold": 50,
            "dataset_pass_rate_threshold": 100,
            "datasets": datasets,
        }

    return {
        "schema": PLAN_SCHEMA,
        "suite_id": "synthetic-approval-suite",
        "policy": {
            "overall_threshold": 60,
            "ci_threshold": 80,
            "criticality_thresholds": {},
        },
        "agents": [
            agent(
                "approval",
                "critical_risk",
                [matrix("approval", "routine"), matrix("approval", "edge", "denied")],
            ),
            agent("lookup", "low_medium_risk_default", [matrix("lookup", "routine")]),
            agent("intake", "high_risk", [matrix("intake", "routine")]),
        ],
    }


def promptfoo_source(report, export, instrument):
    return {
        "kind": "promptfoo",
        "fingerprint": report["fingerprint"],
        "plan_fingerprint": report["plan_fingerprint"],
        "instrument_sha256": instrument,
    }, {"report": report, "export": export}


def source_suite_fixture():
    archive = PACKAGE.parents[1] / "docs/results/2026/11-21/promptfoo-import/rubric"
    report = json.loads((archive / "report.json").read_bytes())
    export = json.loads((archive / "promptfoo-export.json").read_bytes())
    instrument = sha256((archive / "fixture-judge.cjs").read_bytes()).hexdigest()
    descriptor, source = promptfoo_source(report, export, instrument)
    plan = suite_fixture()
    plan["schema"] = SOURCE_PLAN_SCHEMA
    plan["suite_id"] = "mixed-judging-suite"
    plan["policy"]["overall_threshold"] = 50
    critical, standard = plan["agents"][:2]
    plan["agents"] = [critical, standard]
    matrix = critical["datasets"][0]
    critical["id"] = matrix["eval_set"] = report["plan"]["eval_set"]
    critical["datasets"] = [{"kind": "matrix", "plan": matrix}, descriptor]
    standard["datasets"] = [{"kind": "matrix", "plan": standard["datasets"][0]}]
    return {"plan": plan, "sources": {report["fingerprint"]: source}}


class SuiteTests(unittest.TestCase):
    def test_stopped_native_matrix_withholds_the_suite_and_preserves_batch_evidence(
        self,
    ):
        plan = suite_fixture()
        critical = plan["agents"][0]
        matrix = json.loads(BATCHED_PLAN.read_bytes())
        matrix["eval_set"] = critical["id"]
        critical["datasets"] = [matrix]
        record = execute_suite(plan)
        dataset = record["agents"][0]["datasets"][0]
        self.assertEqual(
            dataset["unexecuted_row_ids"], ["reply-3", "reply-4", "reply-5"]
        )
        self.assertEqual(
            dataset["batch_progress"]["stop_reason"]["type"], "dataset_pass_impossible"
        )
        self.assertEqual(record["decision"], "hard_fail")
        self.assertTrue(
            verify_suite(
                {
                    "record": record,
                    "expected_plan_fingerprint": record["plan_fingerprint"],
                }
            )["verified"]
        )

    def test_source_suite_binds_archives_and_replays_without_embedding_them(self):
        request = source_suite_fixture()
        record = execute_source_suite(request)
        pooled = record["agents"][0]
        external = pooled["datasets"][1]
        self.assertEqual(
            [item["kind"] for item in pooled["datasets"]], ["matrix", "promptfoo"]
        )
        self.assertEqual(external["matrix_decision"], "soft_fail")
        self.assertEqual(pooled["gate"]["score"], 93)
        self.assertEqual(record["gates"]["ci"]["score"], 96.5)
        self.assertEqual(record["decision"], "hard_fail")
        self.assertNotIn(b"Synthetic rubric verdict", encode_artifact(record))
        self.assertNotIn(b'"export":', encode_artifact(record))
        self.assertTrue(
            verify_source_suite(
                {
                    "record": record,
                    "sources": request["sources"],
                    "expected_plan_fingerprint": record["plan_fingerprint"],
                }
            )["verified"]
        )

        descriptor = request["plan"]["agents"][0]["datasets"][1]
        fingerprint = descriptor["fingerprint"]
        source = request["sources"][fingerprint]
        with self.assertRaisesRegex(ArtifactError, "missing_suite_source"):
            execute_source_suite({**request, "sources": {}})
        with self.assertRaisesRegex(ArtifactError, "unexpected_suite_source"):
            execute_source_suite(
                {**request, "sources": {**request["sources"], "extra": source}}
            )
        changed = deepcopy(request)
        changed["sources"][fingerprint]["report"]["results"][0]["value"] = 100
        with self.assertRaisesRegex(ArtifactError, "promptfoo_report_replay_mismatch"):
            execute_source_suite(changed)
        changed = deepcopy(request)
        changed["plan"]["agents"][0]["datasets"][1]["plan_fingerprint"] = "0" * 64
        with self.assertRaisesRegex(ArtifactError, "promptfoo_expected_plan_mismatch"):
            execute_source_suite(changed)

        unavailable_export = deepcopy(source["export"])
        row = unavailable_export["results"]["results"][0]
        row["gradingResult"]["componentResults"][0]["metadata"]["graderError"] = True
        unavailable_plan = {
            **source["report"]["plan"],
            "source_sha256": sha256(encode_artifact(unavailable_export)).hexdigest(),
        }
        unavailable = import_promptfoo(
            {"plan": unavailable_plan, "export": unavailable_export}
        )
        unavailable_ref, unavailable_source = promptfoo_source(
            unavailable, unavailable_export, descriptor["instrument_sha256"]
        )
        changed = deepcopy(request)
        changed["plan"]["agents"][0]["datasets"][1] = unavailable_ref
        changed["sources"] = {unavailable_ref["fingerprint"]: unavailable_source}
        blocked = execute_source_suite(changed)["agents"][0]["datasets"][1]
        self.assertEqual(blocked["gate"]["final_decision"], "hard_fail")
        self.assertEqual(blocked["unusable_metrics"][0]["evaluator"], "greeting-rubric")

        # A new import plan can legitimately rename a dataset. It cannot make the
        # same underlying result count twice in a suite.
        other = import_promptfoo(
            {
                "plan": {**source["report"]["plan"], "dataset": "another-dataset"},
                "export": source["export"],
            }
        )
        duplicate, duplicate_source = promptfoo_source(
            other, source["export"], descriptor["instrument_sha256"]
        )
        request["plan"]["agents"][0]["datasets"].append(duplicate)
        request["sources"][duplicate["fingerprint"]] = duplicate_source
        with self.assertRaisesRegex(ArtifactError, "duplicate_suite_source"):
            execute_source_suite(request)
        duplicate["instrument_sha256"] = "0" * 64
        with self.assertRaisesRegex(
            ArtifactError, "suite_evaluator_definition_changed"
        ):
            execute_source_suite(request)

        reexported = deepcopy(source["export"])
        reexported["metadata"]["exportedAt"] = (
            "another archive of the same Promptfoo evaluation"
        )
        self.assertIsInstance(reexported["evalId"], str)
        new_report = import_promptfoo(
            {
                "plan": {
                    **other["plan"],
                    "source_sha256": sha256(encode_artifact(reexported)).hexdigest(),
                },
                "export": reexported,
            }
        )
        new_descriptor, new_source = promptfoo_source(
            new_report, reexported, descriptor["instrument_sha256"]
        )
        request["plan"]["agents"][0]["datasets"][-1] = new_descriptor
        del request["sources"][duplicate["fingerprint"]]
        request["sources"][new_descriptor["fingerprint"]] = new_source
        with self.assertRaisesRegex(ArtifactError, "duplicate_suite_source"):
            execute_source_suite(request)

    def test_group_gate_remains_independent_of_a_passing_average(self):
        plan = suite_fixture()
        artifact = execute_suite(plan)
        approval = artifact["agents"][0]
        self.assertEqual(approval["gate"]["details"]["dataset_pass_rate"], 50)
        self.assertEqual(approval["gate"]["final_decision"], "soft_fail")
        self.assertEqual(artifact["gates"]["ci"]["score"], 83.333)
        self.assertTrue(artifact["gates"]["ci"]["passed"])
        self.assertEqual(
            artifact["gates"]["run"]["details"]["criticality_group_failures"],
            ["critical"],
        )
        self.assertEqual(artifact["decision"], "hard_fail")
        for recorded, matrix in zip(
            approval["datasets"], plan["agents"][0]["datasets"], strict=True
        ):
            self.assertEqual(
                recorded["source_fingerprint"], execute_plan(matrix)["fingerprint"]
            )
        identity = artifact["plan_fingerprint"]
        self.assertTrue(
            verify_suite({"record": artifact, "expected_plan_fingerprint": identity})[
                "verified"
            ]
        )
        plan["agents"][0]["datasets"][1]["rows"][0]["output"] = "approved"
        new = execute_suite(plan)
        self.assertEqual(new["decision"], "pass")
        with self.assertRaisesRegex(ArtifactError, "suite_expected_plan_mismatch"):
            verify_suite({"record": new, "expected_plan_fingerprint": identity})
        artifact["gates"]["run"]["passed"] = True
        with self.assertRaisesRegex(ArtifactError, "suite_record_replay_mismatch"):
            verify_suite({"record": artifact, "expected_plan_fingerprint": identity})

    def test_rejects_duplicate_or_changed_definitions_and_propagates_unusable_rows(
        self,
    ):
        plan = suite_fixture()
        approval = plan["agents"][0]
        pinned_approval = deepcopy(approval)
        matrix = pinned_approval["datasets"][0]
        matrix["schema"] = PINNED_PLAN_SCHEMA
        matrix["eval_set_version"] = {
            "set_id": "approval",
            "version_id": "v1",
            "fingerprint": "a" * 64,
            "implementations": validate_evaluators(
                {"evaluators": matrix["evaluators"]}
            )["implementations"],
        }
        with self.assertRaisesRegex(
            ArtifactError, "suite_eval_set_versions_do_not_match"
        ):
            execute_suite({**plan, "agents": [pinned_approval]})
        approval["datasets"][1]["evaluators"][0]["weight"] = 2
        with self.assertRaisesRegex(
            ArtifactError, "suite_evaluator_definition_changed"
        ):
            execute_suite(plan)
        approval["datasets"][1]["evaluators"][0].pop("weight")
        approval["datasets"][1]["dataset"] = "routine"
        with self.assertRaisesRegex(ArtifactError, "invalid_suite_dataset_identity"):
            execute_suite(plan)
        approval["datasets"][1]["dataset"] = "edge"
        approval["dataset_pass_rate_threshold"] = 0
        approval["eval_set_threshold"] = 0
        edge_row = approval["datasets"][1]["rows"][0]
        edge_row.pop("expected")
        result = execute_suite(plan)
        edge = result["agents"][0]["datasets"][1]
        self.assertEqual(
            edge["unusable_metrics"], [{"row_id": "review", "evaluator": "reference"}]
        )
        self.assertTrue(edge["gate"]["details"]["matrix_hard_failure"])
        self.assertEqual(result["decision"], "hard_fail")
        for dataset in approval["datasets"]:
            dataset["evaluators"][0]["applies_when"] = ["expected"]
        result = execute_suite(plan)
        edge = result["agents"][0]["datasets"][1]
        self.assertEqual(edge["uncovered_rows"], ["review"])
        self.assertEqual(result["decision"], "hard_fail")

    def test_node_cli_http_and_replay_match(self):
        for plan, prefix, path in (
            (suite_fixture(), "suite-", ""),
            (source_suite_fixture(), "suite-source-", "sources/"),
        ):
            with self.subTest(prefix=prefix):
                self._verify_transport(plan, prefix, path)

    def _verify_transport(self, plan, prefix, path):
        body = encode_artifact(plan)
        env = {
            **os.environ,
            "OPEN_EVALS_PYTHON": sys.executable,
            "PYTHONPATH": str(PACKAGE / "src"),
        }
        with patch.dict(os.environ, env, clear=True):
            app = create_app(TOKEN)
        command = ["node", "apps/cli/bin/open-evals.mjs", "engine"]
        cli = subprocess.run(
            [*command, prefix + "run", "-"],
            cwd=PACKAGE.parents[1],
            env=env,
            input=body,
            capture_output=True,
            timeout=12,
        )
        self.assertEqual(cli.returncode, 3, cli.stderr.decode())
        benchmark = subprocess.run(
            [
                "node",
                "apps/cli/bin/open-evals.mjs",
                "benchmark",
                "run",
                "--file",
                "-",
                *(["--kind", "sources"] if "sources" in plan else []),
            ],
            cwd=PACKAGE.parents[1],
            env={**env, "OPEN_EVALS_URL": "http://127.0.0.1:1"},
            input=body,
            capture_output=True,
            timeout=12,
        )
        self.assertEqual(benchmark.returncode, 3, benchmark.stderr.decode())
        self.assertEqual(benchmark.stdout, cli.stdout)
        record = json.loads(cli.stdout)
        verification = {
            "record": record,
            "expected_plan_fingerprint": record["plan_fingerprint"],
        }
        if "sources" in plan:
            verification["sources"] = plan["sources"]
        replay = subprocess.run(
            [*command, prefix + "verify", "-"],
            cwd=PACKAGE.parents[1],
            env=env,
            input=encode_artifact(verification),
            capture_output=True,
            timeout=12,
            check=True,
        )
        with make_server("127.0.0.1", 0, app, handler_class=QuietHandler) as server:
            service = Thread(
                target=server.serve_forever, kwargs={"poll_interval": 0.01}
            )
            service.start()

            def post(action, value):
                wire = Request(
                    f"http://127.0.0.1:{server.server_port}/v1/suites/{path}{action}",
                    data=encode_artifact(value),
                    headers={
                        "Authorization": f"Bearer {TOKEN}",
                        "Content-Type": "application/json",
                    },
                )
                with urlopen(wire, timeout=8) as response:
                    return response.read()

            try:
                self.assertEqual(post("run", plan), cli.stdout)
                self.assertEqual(post("verify", verification), replay.stdout)
                edited = deepcopy(verification)
                edited["record"]["agents"][0]["gate"]["score"] = 100
                with self.assertRaises(HTTPError) as error:
                    post("verify", edited)
                self.assertEqual(error.exception.code, 422)
            finally:
                server.shutdown()
                service.join(timeout=2)
