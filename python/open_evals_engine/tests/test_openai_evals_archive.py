"""Replay an OpenAI Evals archive across the library, CLI, and HTTP worker."""

import json
import os
import subprocess
import sys
import unittest
from copy import deepcopy
from threading import Thread
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from wsgiref.simple_server import make_server

from open_evals_engine.artifacts import ArtifactError, _fingerprint, encode_artifact
from open_evals_engine.openai_evals_archive import (
    PLAN_SCHEMA,
    import_openai_evals,
    pin_openai_evals,
    verify_openai_evals,
)
from open_evals_engine.suites import (
    SOURCE_PLAN_SCHEMA,
    execute_source_suite,
    verify_source_suite,
)
from open_evals_engine.worker_api import create_app
from test_artifacts import PACKAGE, TOKEN, QuietHandler
from test_suites import suite_fixture


def fixture():
    criteria = [
        {"name": "Correct policy", "type": "label_model", "model": "fixture"},
        {"name": "Response quality", "type": "score_model", "range": [1, 5]},
    ]
    definition = {"object": "eval", "id": "eval_fixture", "testing_criteria": criteria}
    run = {
        "object": "eval.run",
        "id": "evalrun_fixture",
        "eval_id": definition["id"],
        "status": "completed",
        "result_counts": {"total": 2, "passed": 2, "failed": 0, "errored": 0},
    }
    items = [
        {
            "object": "eval.run.output_item",
            "id": f"outputitem_{index}",
            "datasource_item_id": index,
            "eval_id": definition["id"],
            "run_id": run["id"],
            "status": "pass",
            "datasource_item": {
                "metadata": {"row_id": f"row-{index}"},
                "input": "Private archive input",
            },
            "sample": {"error": None, "output": [{"content": "Private response"}]},
            "results": [
                {"name": "Response quality-id", "score": score, "passed": True},
                {"name": "Correct policy", "score": 1, "passed": True},
            ],
        }
        for index, score in ((2, 5), (1, 4.5))
    ]
    archive = {"evaluation": definition, "run": run, "output_items": items}
    plan = {
        "schema": PLAN_SCHEMA,
        "source_sha256": _fingerprint(archive),
        "dataset": "historical-rubric",
        "eval_set": "approval",
        "dataset_kind": "benchmark",
        "row_id_path": "metadata.row_id",
        "rows": ["row-1", "row-2"],
        "threshold": 80,
        "evaluators": [
            {
                "name": "policy",
                "provider_name": "Correct policy",
                "criterion_type": "label_model",
                "score_range": [0, 1],
                "threshold": 100,
                "critical": True,
            },
            {
                "name": "quality",
                "provider_name": "Response quality",
                "result_name": "Response quality-id",
                "criterion_type": "score_model",
                "score_range": [1, 5],
                "threshold": 80,
            },
        ],
    }
    return {"plan": plan, "archive": archive}


def replay_request(request, report):
    return {
        "report": report,
        "archive": request["archive"],
        "expected_plan_fingerprint": _fingerprint(request["plan"]),
    }


def repin(request):
    request["plan"]["source_sha256"] = _fingerprint(request["archive"])


def archived_suite_fixture():
    imported = fixture()
    report = import_openai_evals(imported)
    descriptor = {
        "kind": "openai-evals",
        "fingerprint": report["fingerprint"],
        "plan_fingerprint": report["plan_fingerprint"],
        "instrument_sha256": report["source"]["instrument_sha256"],
    }
    plan = suite_fixture()
    plan["schema"] = SOURCE_PLAN_SCHEMA
    agent = plan["agents"][0]
    plan["agents"] = [agent]
    agent["datasets"] = [{"kind": "matrix", "plan": agent["datasets"][0]}, descriptor]
    sources = {
        report["fingerprint"]: {"report": report, "archive": imported["archive"]}
    }
    return {"plan": plan, "sources": sources}


class OpenAIEvalsArchiveTests(unittest.TestCase):
    def test_pins_archive_and_replays_sealed_rows_without_echoing_raw_data(self):
        request = fixture()
        pin = pin_openai_evals(request["archive"])
        report = import_openai_evals(request)
        self.assertEqual(report["decision"], "pass")
        self.assertEqual(
            report["source"]["instrument_sha256"], pin["instrument_sha256"]
        )
        self.assertEqual(report["plan"]["source_sha256"], pin["source_sha256"])
        self.assertEqual(report["source"]["result_counts"]["passed"], 2)
        self.assertEqual(
            [
                (row["row_id"], row["evaluator_name"], row["value"])
                for row in report["results"]
            ],
            [
                ("row-1", "policy", 100),
                ("row-1", "quality", 87.5),
                ("row-2", "policy", 100),
                ("row-2", "quality", 100),
            ],
        )
        self.assertNotIn(b"Private", encode_artifact(report))
        self.assertEqual(
            verify_openai_evals(replay_request(request, report)),
            {
                "verified": True,
                "fingerprint": report["fingerprint"],
                "decision": "pass",
            },
        )
        changed = deepcopy(report)
        changed["results"][0]["value"] = 0
        changed.pop("fingerprint")
        changed["fingerprint"] = _fingerprint(changed)
        with self.assertRaisesRegex(ArtifactError, "report_replay_mismatch"):
            verify_openai_evals(replay_request(request, changed))
        with self.assertRaisesRegex(ArtifactError, "plan_mismatch"):
            verify_openai_evals(
                {
                    **replay_request(request, report),
                    "expected_plan_fingerprint": "0" * 64,
                }
            )

    def test_portable_gate_uses_declared_scale_and_threshold(self):
        request = fixture()
        request["plan"]["evaluators"][1]["threshold"] = 90
        report = import_openai_evals(request)
        self.assertEqual(report["decision"], "soft_fail")
        self.assertTrue(report["results"][1]["passed"])
        self.assertFalse(report["gates"]["rows"]["rows"][0]["passed"])
        self.assertEqual(report["source"]["result_counts"]["passed"], 2)

    def test_provider_failure_and_infrastructure_are_distinct(self):
        request = fixture()
        items = request["archive"]["output_items"]
        items[0].update(status="fail")
        items[0]["results"][0].update(score=1, passed=False)
        items[1].update(status="error", sample={"error": {"code": "fixture"}})
        request["archive"]["run"]["result_counts"].update(passed=0, failed=1, errored=1)
        repin(request)
        report = import_openai_evals(request)
        self.assertEqual(report["decision"], "hard_fail")
        self.assertEqual(report["uncovered_rows"], ["row-1"])
        self.assertEqual(
            [result["outcome"] for result in report["results"]],
            [
                "inconclusive_infrastructure",
                "inconclusive_infrastructure",
                "passed",
                "failed_task",
            ],
        )
        request = fixture()
        request["archive"]["output_items"][0]["results"][0]["sample"] = {
            "error": {"code": "fixture"}
        }
        repin(request)
        report = import_openai_evals(request)
        self.assertEqual(report["decision"], "hard_fail")
        self.assertEqual(report["results"][-1]["outcome"], "failed_verifier")

    def test_rejects_edited_or_incomplete_archive_even_after_repinning(self):
        edits = [
            (
                lambda archive: archive["run"].update(status="in_progress"),
                "run_not_complete",
            ),
            (
                lambda archive: archive["run"].update(eval_id="different"),
                "run_not_complete",
            ),
            (lambda archive: archive["output_items"].pop(), "item_counts_mismatch"),
            (
                lambda archive: archive["output_items"][0].update(run_id="different"),
                "item_run_mismatch",
            ),
            (
                lambda archive: archive["output_items"][0].update(id="outputitem_1"),
                "item_identity_invalid",
            ),
            (
                lambda archive: archive["output_items"][0].update(datasource_item_id=1),
                "item_identity_invalid",
            ),
            (
                lambda archive: archive["output_items"][0]["datasource_item"][
                    "metadata"
                ].update(row_id="row-1"),
                "rows_do_not_match",
            ),
            (
                lambda archive: archive["output_items"][0]["results"].pop(),
                "graders_do_not_match",
            ),
            (
                lambda archive: archive["output_items"][0]["results"][0].update(
                    passed=False
                ),
                "item_verdict_mismatch",
            ),
            (
                lambda archive: archive["output_items"][0]["results"][0].update(
                    score=6
                ),
                "invalid_metric_threshold_or_weight",
            ),
        ]
        for edit, error in edits:
            with self.subTest(error=error):
                request = fixture()
                edit(request["archive"])
                with self.assertRaisesRegex(
                    ArtifactError, "source_fingerprint_mismatch"
                ):
                    import_openai_evals(request)
                repin(request)
                with self.assertRaisesRegex(ArtifactError, error):
                    import_openai_evals(request)

    def test_rejects_inferred_row_identity_or_changed_criteria(self):
        request = fixture()
        request["plan"]["row_id_path"] = "position"
        with self.assertRaisesRegex(ArtifactError, "invalid_artifact_identifier"):
            import_openai_evals(request)
        request = fixture()
        request["plan"]["rows"][0] = "row-2"
        with self.assertRaisesRegex(ArtifactError, "rows_do_not_match"):
            import_openai_evals(request)
        request = fixture()
        request["plan"]["evaluators"][0]["criterion_type"] = "string_check"
        with self.assertRaisesRegex(ArtifactError, "graders_do_not_match"):
            import_openai_evals(request)

    def test_combines_portable_matrix_with_verified_archived_measurements(self):
        request = archived_suite_fixture()
        completed = execute_source_suite(request)
        self.assertEqual(completed["decision"], "pass")
        self.assertEqual(completed["agents"][0]["datasets"][1]["kind"], "openai-evals")
        self.assertNotIn(b"Private", encode_artifact(completed))
        self.assertTrue(
            verify_source_suite(
                {
                    "record": completed,
                    "sources": request["sources"],
                    "expected_plan_fingerprint": completed["plan_fingerprint"],
                }
            )["verified"]
        )
        datasets = request["plan"]["agents"][0]["datasets"]
        descriptor = datasets[1]
        datasets[1] = {**descriptor, "instrument_sha256": "a" * 64}
        with self.assertRaisesRegex(ArtifactError, "suite_source_instrument_mismatch"):
            execute_source_suite(request)

        duplicate = fixture()
        duplicate["plan"]["dataset"] = "repinned-dataset"
        duplicate["archive"]["output_items"].reverse()
        repin(duplicate)
        duplicate_report = import_openai_evals(duplicate)
        pin = duplicate_report["fingerprint"]
        datasets[1] = descriptor
        datasets.append(
            {
                **descriptor,
                "fingerprint": pin,
                "plan_fingerprint": duplicate_report["plan_fingerprint"],
            }
        )
        request["sources"][pin] = {
            "archive": duplicate["archive"],
            "report": duplicate_report,
        }
        with self.assertRaisesRegex(ArtifactError, "duplicate_suite_source"):
            execute_source_suite(request)

    def test_node_cli_and_http_agree_and_require_authorization(self):
        request = fixture()
        request["plan"]["evaluators"][1]["threshold"] = 90
        environment = {
            **os.environ,
            "PYTHONPATH": str(PACKAGE / "src"),
            "OPEN_EVALS_PYTHON": sys.executable,
        }
        with patch.dict(os.environ, environment, clear=True):
            app = create_app(TOKEN)

        def cli(command, value, status=0):
            result = subprocess.run(
                [
                    "node",
                    "apps/cli/bin/open-evals.mjs",
                    "engine",
                    command,
                    "-",
                ],
                cwd=PACKAGE.parents[1],
                input=encode_artifact(value),
                env=environment,
                capture_output=True,
                timeout=15,
            )
            self.assertEqual(result.returncode, status, result.stderr)
            return json.loads(result.stdout)

        pin = cli("openai-evals-pin", request["archive"])
        report = cli("openai-evals-import", request, 3)
        self.assertEqual(report["decision"], "soft_fail")
        verify = replay_request(request, report)
        receipt = cli("openai-evals-verify", verify)
        self.assertEqual(receipt["fingerprint"], report["fingerprint"])
        suite = archived_suite_fixture()
        suite_record = cli("suite-source-run", suite)
        suite_verify = {
            "record": suite_record,
            "expected_plan_fingerprint": suite_record["plan_fingerprint"],
            "sources": suite["sources"],
        }
        suite_receipt = cli("suite-source-verify", suite_verify)
        with make_server("127.0.0.1", 0, app, handler_class=QuietHandler) as server:
            service = Thread(
                target=server.serve_forever, kwargs={"poll_interval": 0.01}
            )
            service.start()

            def send(path, value, headers):
                wire = Request(
                    f"http://127.0.0.1:{server.server_port}/v1{path}",
                    data=encode_artifact(value),
                    headers={"Content-Type": "application/json", **headers},
                )
                with urlopen(wire, timeout=10) as response:
                    return json.load(response)

            try:
                intake = "/imports/openai-evals"
                with self.assertRaises(HTTPError) as unauthorized:
                    send(intake, request, {})
                self.assertEqual(unauthorized.exception.code, 401)
                headers = {"Authorization": f"Bearer {TOKEN}"}
                self.assertEqual(
                    send(intake + "/pin", request["archive"], headers), pin
                )
                self.assertEqual(send(intake, request, headers), report)
                self.assertEqual(send(intake + "/verify", verify, headers), receipt)
                self.assertEqual(
                    send("/suites/sources/run", suite, headers), suite_record
                )
                self.assertEqual(
                    send("/suites/sources/verify", suite_verify, headers), suite_receipt
                )
                with self.assertRaises(HTTPError) as invalid:
                    send(
                        intake + "/verify",
                        {**verify, "report": {**report, "decision": "pass"}},
                        headers,
                    )
                self.assertEqual(invalid.exception.code, 422)
            finally:
                server.shutdown()
                service.join()
