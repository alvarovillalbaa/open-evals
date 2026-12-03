"""Prove declared suite reducers execute, replay, and retain hard evidence gates."""

import json
import os
import subprocess
import sys
from copy import deepcopy
from unittest import TestCase

from open_evals_engine.aggregation.suite_policy import bound_graph_suite_datasets
from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.comparison.suite_release import replay_engine_suite
from open_evals_engine.suite_sequences import (
    PLAN_SCHEMA as SEQUENCE_SCHEMA,
    execute_suite_sequence,
    prepare_suite_sequence,
)
from open_evals_engine.suites import (
    POLICY_PLAN_SCHEMA,
    POLICY_RECORD_SCHEMA,
    POLICY_SOURCE_PLAN_SCHEMA,
    POLICY_SOURCE_RECORD_SCHEMA,
    execute_pinned_suite,
    execute_source_suite,
    execute_suite,
    verify_source_suite,
    verify_suite,
)
from test_release_evidence import CLI
from test_release_sources import openai_request
from test_suites import source_suite_fixture, suite_fixture


def policy_config():
    return {
        "row": {"reducer": "weighted_mean", "threshold": 80},
        "task": {"reducer": "min", "threshold": 80},
        "dataset": {"reducer": "pass_rate"},
        "agent": {"reducer": "mean"},
        "cross_agent": {"reducer": "mean"},
    }


def weighted_fixture():
    plan = suite_fixture()
    plan["schema"] = POLICY_PLAN_SCHEMA
    plan["aggregation"] = policy_config()
    approval = plan["agents"][0]
    approval.update(eval_set_threshold=80, dataset_pass_rate_threshold=50)
    approval["datasets"][1]["dataset_kind"] = "adversarial"
    plan["aggregation"]["agent"] = {
        "reducer": "weighted_mean",
        "weights": {"synthetic_seed": 9, "adversarial": 1},
    }
    return plan


class SuitePolicyTests(TestCase):
    def test_graph_bound_uses_the_same_dataset_gate_as_the_optimistic_completion(self):
        from test_release_terminal_api import TerminalReleaseWorkerTests

        plan = weighted_fixture()
        plan["agents"] = plan["agents"][:1]
        agent = plan["agents"][0]
        matrix = agent["datasets"][0]
        agent["datasets"] = [matrix]
        matrix.update(
            dataset_kind="benchmark",
            threshold=50,
            evaluators=[
                {
                    "name": "system-case",
                    "metric_id": "json_path_equals",
                    "threshold": 100,
                    "params": {"path": "passed", "expected": True},
                }
            ],
            rows=[
                {"row_id": row, "input": row, "output": {"passed": passed}}
                for row, passed in (("first", False), ("second", True), ("third", True))
            ],
        )
        aggregation = plan["aggregation"] = policy_config()
        aggregation["task_groups"] = {
            agent["id"]: {
                matrix["dataset"]: {"paired": ["first", "second"], "single": ["third"]}
            }
        }
        manifest = {
            "dataset": matrix["dataset"],
            "dataset_kind": "benchmark",
            "evaluators": [{"name": "system-case"}],
            "rows": ["first", "second", "third"],
        }
        check = {
            "system_id": agent["id"],
            "dataset_id": matrix["dataset"],
            "threshold": matrix["threshold"],
            "outcomes": [False],
        }
        request = {
            "aggregation": aggregation,
            "matrices": {agent["id"]: [manifest]},
            "checks": [check],
        }
        for policy in (
            {"reducer": "min"},
            {"reducer": "mean"},
            {"reducer": "pass_rate", "score_floor": 10},
            {"reducer": "pass_rate", "minimum_inputs": 3},
            {"reducer": "lower_confidence_bound", "confidence": 0.95},
            {"reducer": "pass_rate"},
        ):
            with self.subTest(policy=policy):
                aggregation["dataset"] = policy
                record = execute_suite(plan)
                gate = record["agents"][0]["datasets"][0]["aggregation"]["gate"]
                expected = (
                    None
                    if gate["passed"]
                    else {
                        "check_index": 0,
                        "max_possible_score": gate["score"],
                        "threshold": matrix["threshold"],
                        "reasons": gate["reasons"],
                    }
                )
                self.assertEqual(
                    bound_graph_suite_datasets(request),
                    {
                        "aggregation_fingerprint": record["aggregation_fingerprint"],
                        "stop": expected,
                    },
                )

        worker = TerminalReleaseWorkerTests()
        worker.setUp()
        self.addCleanup(worker.doCleanups)
        with worker.worker(configured=False) as call:
            route = "suites/aggregation/bound"
            aggregation["dataset"] = {"reducer": "min"}
            self.assertEqual(call(route, request, authorized=False)[0], 401)
            self.assertEqual(
                call(route, request), (200, bound_graph_suite_datasets(request))
            )
            check["outcomes"] = [1]
            self.assertEqual(call(route, request)[0], 422)
            check["outcomes"] = [False]
            manifest["evaluators"] = [{"name": "harbor-task"}]
            self.assertEqual(call(route, request)[0], 422)

    def test_declared_weights_replace_soft_scores_without_removing_hard_gates(self):
        plan = weighted_fixture()
        record = execute_suite(plan)
        self.assertEqual(record["schema"], POLICY_RECORD_SCHEMA)
        self.assertEqual(record["agents"][0]["gate"]["score"], 90)
        self.assertEqual(record["decision"], "pass")
        self.assertEqual(
            record["agents"][0]["datasets"][1]["matrix_decision"], "soft_fail"
        )
        self.assertEqual(
            record["agents"][0]["datasets"][1]["aggregation"]["gate"]["score"], 0
        )
        lighter = deepcopy(plan)
        lighter["aggregation"]["agent"]["weights"]["adversarial"] = 9
        self.assertEqual(execute_suite(lighter)["decision"], "hard_fail")
        plan["aggregation"]["row"]["hard_fail_metrics"] = ["reference"]
        hard = execute_suite(plan)
        self.assertEqual(hard["decision"], "hard_fail")
        row = hard["agents"][0]["datasets"][1]["aggregation"]["rows"]["review"]
        self.assertIn("hard_fail_evaluator_failed_or_missing", row["reasons"])
        self.assertTrue(row["hard_fail"])

    def test_tasks_partition_declared_rows_and_apply_a_minimum(self):
        plan = weighted_fixture()
        approval = plan["agents"][0]
        plan["agents"] = [approval]
        approval.update(eval_set_threshold=50, dataset_pass_rate_threshold=50)
        plan["policy"]["ci_threshold"] = 40
        edge = approval["datasets"][1]
        edge["threshold"] = 50
        edge["rows"].append(
            {**edge["rows"][0], "row_id": "pass-row", "output": "approved"}
        )
        record = execute_suite(plan)
        self.assertEqual(record["decision"], "pass")
        self.assertEqual(
            record["agents"][0]["datasets"][1]["aggregation"]["gate"]["score"], 50
        )
        plan["aggregation"]["task_groups"] = {
            "approval": {"edge": {"edge-task": ["review", "pass-row"]}}
        }
        plan["aggregation"]["dataset"]["score_floor"] = 50
        completed = execute_suite(plan)
        self.assertEqual(completed["decision"], "pass")
        edge_report = completed["agents"][0]["datasets"][1]["aggregation"]
        self.assertEqual(edge_report["tasks"]["edge-task"]["score"], 0)
        self.assertIn("score_floor_not_met", edge_report["gate"]["reasons"])
        self.assertNotEqual(
            record["aggregation_fingerprint"], completed["aggregation_fingerprint"]
        )
        plan["aggregation"]["task_groups"]["approval"]["edge"]["edge-task"] = ["review"]
        with self.assertRaisesRegex(ArtifactError, "invalid_suite_task_partition"):
            execute_suite(plan)

    def test_wilson_uses_agent_passes_and_can_withhold_a_passing_run(self):
        plan = weighted_fixture()
        plan["policy"]["ci_threshold"] = 60
        plan["aggregation"]["cross_agent"] = {
            "reducer": "lower_confidence_bound",
            "confidence": 0.95,
        }
        record = execute_suite(plan)
        self.assertTrue(record["gates"]["run"]["passed"])
        self.assertAlmostEqual(record["gates"]["ci"]["score"], 52.58, places=1)
        self.assertEqual(record["decision"], "soft_fail")
        plan["aggregation"]["cross_agent"]["minimum_inputs"] = 4
        self.assertEqual(execute_suite(plan)["decision"], "hard_fail")

    def test_original_imports_replay_with_independent_policy_and_release_pins(self):
        request = source_suite_fixture()
        request["plan"].update(
            schema=POLICY_SOURCE_PLAN_SCHEMA, aggregation=policy_config()
        )
        record = execute_source_suite(request)
        self.assertEqual(record["schema"], POLICY_SOURCE_RECORD_SCHEMA)
        pin = record["plan_fingerprint"]
        self.assertTrue(
            verify_source_suite(
                {
                    "record": record,
                    "sources": request["sources"],
                    "expected_plan_fingerprint": pin,
                }
            )["verified"]
        )
        released, _ = replay_engine_suite(
            {
                "record": record,
                "sources": request["sources"],
                "expected_plan_fingerprint": pin,
                "expected_record_fingerprint": record["fingerprint"],
            },
            record["plan"]["suite_id"],
            pin,
        )
        self.assertEqual(released["decision"], "pass")
        request["plan"]["aggregation"]["task"]["threshold"] = 90
        self.assertEqual(execute_source_suite(request)["decision"], "hard_fail")

    def test_openai_archive_row_id_manifest_uses_the_same_bound_partitions(self):
        request = source_suite_fixture()
        source = openai_request()["sources"]["candidate"]
        imported = source["report"]
        agent = request["plan"]["agents"][0]
        agent["id"] = imported["plan"]["eval_set"]
        agent["datasets"][0]["plan"]["eval_set"] = agent["id"]
        agent["datasets"][1] = {
            "kind": "openai-evals",
            "fingerprint": imported["fingerprint"],
            "plan_fingerprint": imported["plan_fingerprint"],
            "instrument_sha256": imported["source"]["instrument_sha256"],
        }
        request["sources"] = {imported["fingerprint"]: source}
        aggregation = policy_config()
        aggregation["task_groups"] = {
            agent["id"]: {
                imported["plan"]["dataset"]: {"archive-task": imported["plan"]["rows"]}
            }
        }
        request["plan"].update(
            schema=POLICY_SOURCE_PLAN_SCHEMA, aggregation=aggregation
        )
        record = execute_source_suite(request)
        report = record["agents"][0]["datasets"][1]["aggregation"]
        self.assertEqual(set(report["rows"]), set(imported["plan"]["rows"]))
        self.assertEqual(set(report["tasks"]), {"archive-task"})
        self.assertTrue(
            verify_source_suite(
                {
                    "record": record,
                    "sources": request["sources"],
                    "expected_plan_fingerprint": record["plan_fingerprint"],
                }
            )["verified"]
        )

    def test_cli_http_sequence_and_claim_use_the_same_approved_plan(self):
        from test_release_terminal_api import TerminalReleaseWorkerTests

        plan = weighted_fixture()

        def cli(action, argument):
            output = subprocess.run(
                [str(CLI), "engine", action, "-"],
                input=encode_artifact(argument),
                capture_output=True,
                timeout=15,
                env={
                    **os.environ,
                    "OPEN_EVALS_PYTHON": sys.executable,
                    "PYTHONDONTWRITEBYTECODE": "1",
                },
            )
            self.assertEqual(output.returncode, 0, output.stderr)
            return json.loads(output.stdout)

        record = cli("suite-run", plan)
        pin = record["plan_fingerprint"]
        verify = {"record": record, "expected_plan_fingerprint": pin}
        receipt = cli("suite-verify", verify)
        worker = TerminalReleaseWorkerTests()
        worker.setUp()
        self.addCleanup(worker.doCleanups)
        with worker.worker(configured=False) as call:
            manifest = {
                "aggregation": plan["aggregation"],
                "matrices": {
                    agent["id"]: [
                        {
                            "dataset": matrix["dataset"],
                            "dataset_kind": matrix["dataset_kind"],
                            "evaluators": [
                                {"name": item["name"]} for item in matrix["evaluators"]
                            ],
                            "rows": [row["row_id"] for row in matrix["rows"]],
                        }
                        for matrix in agent["datasets"]
                    ]
                    for agent in plan["agents"]
                },
            }
            expected = {"aggregation_fingerprint": record["aggregation_fingerprint"]}
            self.assertEqual(
                call("suites/aggregation/plan", manifest, authorized=False)[0], 401
            )
            self.assertEqual(call("suites/aggregation/plan", manifest), (200, expected))
            self.assertEqual(cli("suite-aggregation-plan", manifest), expected)
            self.assertEqual(call("suites/run", plan), (200, record))
            self.assertEqual(call("suites/verify", verify), (200, receipt))
            malformed = deepcopy(plan)
            malformed["aggregation"]["agent"]["weights"].pop("adversarial")
            self.assertEqual(call("suites/run", malformed)[0], 422)
        edited = deepcopy(record)
        edited["aggregation_fingerprint"] = "0" * 64
        with self.assertRaisesRegex(ArtifactError, "record_replay_mismatch"):
            verify_suite({**verify, "record": edited})
        changed = deepcopy(plan)
        changed["aggregation"]["agent"]["weights"]["adversarial"] = 2

        def unexpected_claim():
            self.fail("A changed policy reached the execution claim")

        with self.assertRaisesRegex(ArtifactError, "suite_expected_plan_mismatch"):
            execute_pinned_suite(
                {"plan": changed},
                expected_plan_fingerprint=pin,
                before_execution=unexpected_claim,
            )
        sequence = prepare_suite_sequence(
            {
                "schema": SEQUENCE_SCHEMA,
                "sequence_id": "policy-demo",
                "strategy": "ordered",
                "phases": [{"id": "first", "suite": plan}],
            }
        )
        result = execute_suite_sequence(sequence)
        self.assertEqual(result["decision"], "pass")
        self.assertEqual(
            result["phases"][0]["suite_fingerprint"], record["fingerprint"]
        )
