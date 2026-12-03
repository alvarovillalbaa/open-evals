"""Exercise ordered suite gating without evaluating any stopped phase."""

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

from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.promptfoo import promptfoo_case_fingerprint
from open_evals_engine.suite_sequences import (
    COLLECTION_PLAN_SCHEMA,
    EXECUTION_RECEIPT_SUITE,
    PLAN_SCHEMA,
    execute_suite_sequence,
    prepare_execution_receipt,
    prepare_suite_sequence,
    project_execution_receipt,
    schedule_suite_sequence,
    verify_suite_sequence,
)
from open_evals_engine.suites import execute_source_suite, execute_suite
from open_evals_engine.worker_api import create_app
from test_artifacts import BATCHED_PLAN, PACKAGE, TOKEN, QuietHandler
from test_suites import source_suite_fixture, suite_fixture


def host_execution_receipt_input(run_id, plan_fingerprint):
    archive = {
        "schema": "evaluation_run_result",
        "schema_version": 1,
        "evaluation_run_id": run_id,
        "plan_fingerprint": plan_fingerprint,
        "status": "passed",
        "executed_row_ids": ["row"],
        "unrun_row_ids": [],
        "final_report": {
            "final_decision": "pass",
            "review_required": False,
            "score": 100.0,
        },
        "agent_gate": {"final_decision": "pass", "passed": True},
        "ci_gate": {"final_decision": "pass", "passed": True},
    }
    raw = json.dumps(archive, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return {
        "run_id": run_id,
        "plan_fingerprint": plan_fingerprint,
        "status": "passed",
        "archive": archive,
        "expected_evidence_sha256": sha256(raw.encode("utf-8")).hexdigest(),
    }


def phase_suite(phase_id, *, failure=None):
    suite = suite_fixture()
    suite["suite_id"] = phase_id + "-suite"
    if failure == "hard":
        approval = suite["agents"][0]
        batch = json.loads(BATCHED_PLAN.read_bytes())
        batch["eval_set"] = approval["id"]
        approval["datasets"] = [batch]
        suite["agents"] = [approval]
    else:
        suite["agents"] = [suite["agents"][1]]
        if failure == "soft":
            suite["agents"][0]["datasets"][0]["rows"][0]["output"] = "unrelated"
    return suite


def smart_fixture(*, failure=None, mixed=False):
    names = ["agent_loop", "trace", "thread", "single_agent", "multi_agent"]
    phases = [
        {
            "id": name,
            "suite": phase_suite(name, failure=failure if name == "trace" else None),
        }
        for name in names
    ]
    sources = {}
    if mixed:
        source = source_suite_fixture()
        phases[2]["suite"] = source["plan"]
        sources["thread"] = source["sources"]
    return {
        "schema": PLAN_SCHEMA,
        "sequence_id": "staged-support-evals",
        "strategy": "smart",
        "phases": phases,
    }, sources


def collection_fixture(*, later=False, failure=None):
    plan, original_sources = smart_fixture(failure=failure, mixed=True)
    plan["schema"] = COLLECTION_PLAN_SCHEMA
    raw = next(iter(original_sources["thread"].values()))
    export = raw["export"]

    def digest(value):
        return sha256(encode_artifact(value)).hexdigest()

    manifest = {
        key: item
        for key, item in raw["report"]["plan"].items()
        if key != "source_sha256"
    }
    thread_suite = plan["phases"][2]["suite"]
    datasets = thread_suite["agents"][0]["datasets"]
    instrument = datasets[1]["instrument_sha256"]
    datasets[1] = {
        "kind": "promptfoo",
        "collection_id": "thread-rubric",
        "instrument_sha256": instrument,
        "manifest": manifest,
        "expected": {
            "version": export["metadata"]["promptfooVersion"],
            "config_sha256": digest(
                {
                    key: item
                    for key, item in export["config"].items()
                    if key != "outputPath"
                }
            ),
            "runtime_sha256": digest(export["runtimeOptions"]),
            "cases": {
                row["vars"]["row_id"]: promptfoo_case_fingerprint(row)
                for row in export["results"]["results"]
            },
        },
    }
    if later:
        final_suite = deepcopy(thread_suite)
        final_suite["suite_id"] = "final-suite"
        final_suite["agents"][0]["datasets"][1]["collection_id"] = "final-rubric"
        plan["phases"][4]["suite"] = final_suite
    return plan, {"export": export, "expected_export_fingerprint": digest(export)}


class SuiteSequenceTests(unittest.TestCase):
    def test_smart_sequence_uses_the_approved_order_and_requires_all_passes(self):
        plan, _ = smart_fixture()
        prepared = prepare_suite_sequence(plan)
        self.assertEqual(
            prepared["plan_fingerprint"], sha256(encode_artifact(plan)).hexdigest()
        )
        records = execute_suite_sequence(prepared)
        self.assertEqual(records["decision"], "pass")
        self.assertIsNone(records["stopped_after"])
        for result, phase in zip(records["phases"], plan["phases"], strict=True):
            suite = execute_suite(phase["suite"])
            self.assertEqual(result["id"], phase["id"])
            self.assertEqual(result["state"], "completed")
            self.assertEqual(result["suite_fingerprint"], suite["fingerprint"])
            self.assertEqual(result["gates"], suite["gates"])
        replay = verify_suite_sequence(
            {
                "record": records,
                "expected_plan_fingerprint": prepared["plan_fingerprint"],
            }
        )
        self.assertEqual(
            replay,
            {
                "verified": True,
                "fingerprint": records["fingerprint"],
                "decision": "pass",
            },
        )

    def test_first_soft_or_hard_failure_prevents_later_suite_evaluation(self):
        for outcome in ("soft", "hard"):
            with self.subTest(outcome=outcome):
                plan, _ = smart_fixture(failure=outcome, mixed=True)
                prepared = prepare_suite_sequence(plan)
                with (
                    patch(
                        "open_evals_engine.suite_sequences.execute_suite",
                        wraps=execute_suite,
                    ) as native,
                    patch(
                        "open_evals_engine.suite_sequences.execute_source_suite"
                    ) as mixed,
                ):
                    record = execute_suite_sequence(prepared)
                    self.assertEqual(
                        [call.args[0]["suite_id"] for call in native.call_args_list],
                        ["agent_loop-suite", "trace-suite"],
                    )
                    mixed.assert_not_called()
                self.assertEqual(record["decision"], outcome + "_fail")
                self.assertEqual(record["stopped_after"], "trace")
                self.assertEqual(
                    [phase["state"] for phase in record["phases"]],
                    ["completed", "completed", "skipped", "skipped", "skipped"],
                )
                self.assertEqual(set(record["phases"][2]), {"id", "suite_id", "state"})
                verification = {
                    "record": record,
                    "expected_plan_fingerprint": record["plan_fingerprint"],
                }
                self.assertEqual(
                    verify_suite_sequence(verification)["decision"], outcome + "_fail"
                )
                report = deepcopy(record)
                report["phases"][2]["state"] = "completed"
                report["decision"] = "pass"
                del report["fingerprint"]
                forged = {
                    **report,
                    "fingerprint": sha256(encode_artifact(report)).hexdigest(),
                }
                with self.assertRaisesRegex(
                    ArtifactError, "suite_sequence_record_replay_mismatch"
                ):
                    verify_suite_sequence({**verification, "record": forged})

    def test_mixed_phase_reuses_its_original_sources_and_rejects_unrelated_evidence(
        self,
    ):
        plan, sources = smart_fixture(mixed=True)
        prepared = prepare_suite_sequence(plan)
        with self.assertRaisesRegex(ArtifactError, "missing_suite_sequence_source"):
            execute_suite_sequence(prepared)
        result = execute_suite_sequence({**prepared, "sources": sources})
        mixed = execute_source_suite(
            {"plan": plan["phases"][2]["suite"], "sources": sources["thread"]}
        )
        self.assertEqual(result["phases"][2]["suite_fingerprint"], mixed["fingerprint"])
        self.assertEqual(result["phases"][2]["decision"], mixed["decision"])
        self.assertEqual(result["stopped_after"], "thread")
        self.assertNotIn(b'"export":', encode_artifact(result))
        verification = {
            "record": result,
            "expected_plan_fingerprint": prepared["plan_fingerprint"],
            "sources": sources,
        }
        self.assertTrue(verify_suite_sequence(verification)["verified"])
        with self.assertRaisesRegex(ArtifactError, "unexpected_suite_sequence_source"):
            execute_suite_sequence({**prepared, "sources": {**sources, "trace": {}}})
        changed = deepcopy(verification)
        source = next(iter(changed["sources"]["thread"].values()))
        source["report"]["results"][0]["value"] = 100
        with self.assertRaisesRegex(ArtifactError, "promptfoo_report_replay_mismatch"):
            verify_suite_sequence(changed)

    def test_ordered_seal_rejects_duplicate_phases_and_a_changed_plan_pin(self):
        plan, _ = smart_fixture()
        plan["phases"].reverse()
        with self.assertRaisesRegex(
            ArtifactError, "invalid_smart_suite_sequence_order"
        ):
            prepare_suite_sequence(plan)
        plan["strategy"] = "ordered"
        prepared = prepare_suite_sequence(plan)
        self.assertEqual(
            execute_suite_sequence(prepared)["phases"][0]["id"], "multi_agent"
        )
        plan["phases"][0]["suite"]["policy"]["ci_threshold"] = 25
        with (
            patch("open_evals_engine.suite_sequences.execute_suite") as runner,
            self.assertRaisesRegex(
                ArtifactError, "suite_sequence_expected_plan_mismatch"
            ),
        ):
            execute_suite_sequence({**prepared, "plan": plan})
        runner.assert_not_called()
        plan["phases"].append(deepcopy(plan["phases"][0]))
        with self.assertRaisesRegex(ArtifactError, "duplicate_suite_sequence_phase"):
            prepare_suite_sequence(plan)

    def test_collection_schedule_reaches_only_the_next_phase_and_stops_on_failure(self):
        plan, export = collection_fixture(later=True)
        pinned = prepare_suite_sequence(plan)
        with patch("open_evals_engine.suite_sequences.execute_source_suite") as mixed:
            waiting = schedule_suite_sequence(pinned)
            self.assertEqual(waiting["next_phase"], "thread")
            self.assertIsNone(waiting["decision"])
            self.assertEqual(
                [item["state"] for item in waiting["phases"]],
                ["completed", "completed", "awaiting_sources", "pending", "pending"],
            )
            with self.assertRaisesRegex(ArtifactError, "source_for_unreached_phase"):
                schedule_suite_sequence(
                    {**pinned, "sources": {"multi_agent": {"final-rubric": export}}}
                )
            mixed.assert_not_called()
        source = {"thread": {"thread-rubric": export}}
        completed = schedule_suite_sequence({**pinned, "sources": source})
        self.assertIsNone(completed["next_phase"])
        self.assertEqual(completed["stopped_after"], "thread")
        self.assertEqual(completed["decision"], "hard_fail")
        self.assertEqual(
            completed["phases"][2]["source_fingerprints"],
            {"thread-rubric": export["expected_export_fingerprint"]},
        )
        self.assertEqual(completed["phases"][4]["state"], "skipped")
        self.assertNotIn(b'"export":', encode_artifact(completed))
        envelope = {
            "record": completed,
            "expected_plan_fingerprint": pinned["plan_fingerprint"],
            "sources": source,
        }
        self.assertTrue(verify_suite_sequence(envelope)["verified"])
        with self.assertRaisesRegex(ArtifactError, "source_for_unreached_phase"):
            schedule_suite_sequence(
                {
                    **pinned,
                    "sources": {**source, "multi_agent": {"final-rubric": export}},
                }
            )
        with self.assertRaisesRegex(ArtifactError, "record_replay_mismatch"):
            verify_suite_sequence({**envelope, "sources": {}})

    def test_collection_schedule_detects_resealed_exports_and_invalid_plans(self):
        plan, export = collection_fixture()
        pinned = prepare_suite_sequence(plan)

        def submit(value):
            return schedule_suite_sequence(
                {**pinned, "sources": {"thread": {"thread-rubric": value}}}
            )

        with self.assertRaisesRegex(ArtifactError, "expected_export_mismatch"):
            submit({**export, "expected_export_fingerprint": "0" * 64})
        for category in ("instrument", "cases", "assertions"):
            changed = deepcopy(export["export"])
            if category == "instrument":
                changed["config"]["metadata"]["changed"] = True
            elif category == "cases":
                changed["results"]["results"][0]["testCase"]["vars"]["input"] = (
                    "Changed case"
                )
            else:
                component = changed["results"]["results"][0]["gradingResult"][
                    "componentResults"
                ][0]
                component["assertion"]["value"] = "A substituted rubric"
            with (
                self.subTest(category=category),
                self.assertRaisesRegex(
                    ArtifactError, f"collection_{category}_mismatch"
                ),
            ):
                submit(
                    {
                        "export": changed,
                        "expected_export_fingerprint": sha256(
                            encode_artifact(changed)
                        ).hexdigest(),
                    }
                )
        plan["phases"][2]["suite"]["policy"]["overall_threshold"] = 101
        with self.assertRaises(ArtifactError):
            prepare_suite_sequence(plan)

    def test_completed_collection_unlocks_a_later_phase_and_checks_run_identity(self):
        plan, collected = collection_fixture(later=True)
        pinned = prepare_suite_sequence(plan)
        report = collected["export"]
        report["results"]["results"][0]["gradingResult"]["componentResults"][0][
            "score"
        ] = 1
        collected["expected_export_fingerprint"] = sha256(
            encode_artifact(report)
        ).hexdigest()
        source = {"thread": {"thread-rubric": collected}}
        reached = schedule_suite_sequence({**pinned, "sources": source})
        self.assertEqual(reached["next_phase"], "multi_agent")
        self.assertEqual(reached["phases"][3]["decision"], "pass")
        duplicate = deepcopy(report)
        duplicate["config"]["outputPath"] = "another-location.json"
        source["multi_agent"] = {
            "final-rubric": {
                "export": duplicate,
                "expected_export_fingerprint": sha256(
                    encode_artifact(duplicate)
                ).hexdigest(),
            }
        }
        with self.assertRaisesRegex(
            ArtifactError, "duplicate_suite_sequence_collection_export"
        ):
            schedule_suite_sequence({**pinned, "sources": source})
        duplicate["evalId"] = "another-evaluation"
        source["multi_agent"]["final-rubric"]["expected_export_fingerprint"] = sha256(
            encode_artifact(duplicate)
        ).hexdigest()
        finished = schedule_suite_sequence({**pinned, "sources": source})
        self.assertEqual(finished["decision"], "pass")
        self.assertIsNone(finished["next_phase"])
        self.assertTrue(
            all(phase["state"] == "completed" for phase in finished["phases"])
        )

    def test_node_cli_and_bearer_worker_replay_the_same_failed_sequence(self):
        plan, _ = smart_fixture(failure="hard", mixed=True)
        env = {
            **os.environ,
            "OPEN_EVALS_PYTHON": sys.executable,
            "PYTHONPATH": str(PACKAGE / "src"),
        }
        with patch.dict(os.environ, env, clear=True):
            app = create_app(TOKEN)
        command = ["node", "apps/cli/bin/open-evals.mjs", "engine"]

        def cli(action, value, status=0):
            result = subprocess.run(
                [*command, f"suite-sequence-{action}", "-"],
                cwd=PACKAGE.parents[1],
                env=env,
                input=json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8"),
                capture_output=True,
                timeout=12,
            )
            self.assertEqual(result.returncode, status, result.stderr.decode())
            return result.stdout

        with make_server("127.0.0.1", 0, app, handler_class=QuietHandler) as server:
            service = Thread(
                target=server.serve_forever, kwargs={"poll_interval": 0.01}
            )
            service.start()

            def post(action, value, token=TOKEN):
                wire = Request(
                    f"http://127.0.0.1:{server.server_port}/v1/suites/sequences/{action}",
                    data=json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8"),
                    headers={
                        "Authorization": f"Bearer {token}",
                        "Content-Type": "application/json",
                    },
                )
                with urlopen(wire, timeout=8) as response:
                    return response.read()

            try:
                with self.assertRaises(HTTPError) as error:
                    post("plan", plan, token="denied")
                self.assertEqual(error.exception.code, 401)
                pinned = cli("plan", plan)
                self.assertEqual(post("plan", plan), pinned)
                prepared = json.loads(pinned)
                run = cli("run", prepared, status=3)
                native = subprocess.run(
                    [
                        "node",
                        "apps/cli/bin/open-evals.mjs",
                        "benchmark",
                        "run",
                        "--file",
                        "-",
                        "--kind",
                        "sequence",
                    ],
                    cwd=PACKAGE.parents[1],
                    env=env,
                    input=encode_artifact(prepared),
                    capture_output=True,
                    timeout=12,
                )
                self.assertEqual(native.returncode, 3, native.stderr.decode())
                self.assertEqual(native.stdout, run)
                self.assertEqual(post("run", prepared), run)
                record = json.loads(run)
                verification = {
                    "record": record,
                    "expected_plan_fingerprint": record["plan_fingerprint"],
                }
                self.assertEqual(
                    post("verify", verification), cli("verify", verification)
                )
                with self.assertRaises(HTTPError) as error:
                    post(
                        "verify",
                        {**verification, "expected_plan_fingerprint": "0" * 64},
                    )
                self.assertEqual(error.exception.code, 422)
                staged, export = collection_fixture()
                prepared = json.loads(cli("plan", staged))
                waiting = post("schedule", prepared)
                self.assertEqual(waiting, cli("schedule", prepared))
                self.assertEqual(json.loads(waiting)["next_phase"], "thread")
                sources = {"thread": {"thread-rubric": export}}
                request = {**prepared, "sources": sources}
                final = post("schedule", request)
                self.assertEqual(final, cli("schedule", request, status=3))
                replay = {
                    "record": json.loads(final),
                    "expected_plan_fingerprint": prepared["plan_fingerprint"],
                    "sources": sources,
                }
                self.assertEqual(post("verify", replay), cli("verify", replay))
                receipt = host_execution_receipt_input("host-run", "a" * 64)
                self.assertEqual(post("receipt", receipt), cli("receipt", receipt))
                self.assertEqual(json.loads(cli("receipt", receipt))["decision"], "pass")
                receipt["archive"]["unrun_row_ids"] = ["withheld"]
                with self.assertRaises(HTTPError) as error:
                    post("receipt", receipt)
                self.assertEqual(error.exception.code, 422)
                cli("receipt", receipt, status=2)
            finally:
                server.shutdown()
                service.join(timeout=2)

    def test_governed_execution_receipts_are_bound_to_the_reached_phase(self):
        plan = {
            "schema": COLLECTION_PLAN_SCHEMA,
            "sequence_id": "reserved-evaluations",
            "strategy": "ordered",
            "phases": [
                {
                    "id": phase,
                    "suite": {
                        "schema": EXECUTION_RECEIPT_SUITE,
                        "suite_id": phase,
                        "runs": {key: key * 64 for key in keys},
                    },
                }
                for phase, keys in (("first", ("a", "b")), ("next", ("c",)))
            ],
        }
        pinned = prepare_suite_sequence(plan)
        first = {
            key: prepare_execution_receipt(host_execution_receipt_input(key, key * 64))
            for key in ("a", "b")
        }
        self.assertEqual(schedule_suite_sequence(pinned)["next_phase"], "first")
        with self.assertRaisesRegex(ArtifactError, "source_for_unreached_phase"):
            schedule_suite_sequence({**pinned, "sources": {"next": {}}})
        with self.assertRaisesRegex(ArtifactError, "receipt_plan_mismatch"):
            schedule_suite_sequence(
                {**pinned, "sources": {"first": {**first, "a": first["b"]}}}
            )
        reached = schedule_suite_sequence({**pinned, "sources": {"first": first}})
        self.assertEqual(reached["next_phase"], "next")
        missing = project_execution_receipt(
            run_id="b", plan_fingerprint="b" * 64, status="failed", archive=None
        )
        self.assertEqual(missing["decision"], "hard_fail")
        blocked_source = {"first": {**first, "b": missing}}
        blocked = schedule_suite_sequence({**pinned, "sources": blocked_source})
        self.assertEqual(blocked["stopped_after"], "first")
        self.assertEqual(blocked["phases"][1]["state"], "skipped")
        self.assertTrue(
            verify_suite_sequence(
                {
                    "record": blocked,
                    "expected_plan_fingerprint": pinned["plan_fingerprint"],
                    "sources": blocked_source,
                }
            )["verified"]
        )

    def test_host_receipt_rejects_a_different_phase_and_keeps_review_gates(self):
        value = host_execution_receipt_input("run", "a" * 64)
        archive = value["archive"]
        keys = {key: val for key, val in value.items() if key != "expected_evidence_sha256"}
        self.assertEqual(prepare_execution_receipt(value)["decision"], "pass")
        with self.assertRaisesRegex(ArtifactError, "archive_identity_mismatch"):
            project_execution_receipt(**{**keys, "run_id": "another-run"})
        for change in (
            {"unrun_row_ids": ["other"]},
            {"executed_row_ids": []},
            {"final_report": {"final_decision": "pass", "review_required": True}},
        ):
            with self.subTest(change=change):
                self.assertEqual(
                    project_execution_receipt(
                        **{**keys, "archive": {**archive, **change}}
                    )["decision"],
                    "hard_fail",
                )
        archive["agent_gate"] = {"final_decision": "soft_fail", "passed": False}
        self.assertEqual(project_execution_receipt(**keys)["decision"], "soft_fail")
        with self.assertRaisesRegex(ArtifactError, "archive_evidence_mismatch"):
            prepare_execution_receipt(value)
