"""Provider export intake binds row, evaluator and arm identity before grading."""

import hashlib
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

from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.comparison.release import (
    PLAN_SCHEMA as RELEASE_PLAN_SCHEMA,
    PROMPTFOO_PROJECTION_SCHEMA,
    compare_release_runs,
    project_release_run,
    verify_release_comparison,
)
from open_evals_engine.improvement_evidence import prepare_improvement_evidence
from open_evals_engine.promptfoo import (
    PLAN_SCHEMA,
    import_promptfoo,
    project_promptfoo_judge_receipts,
    verify_promptfoo,
)
from open_evals_engine.worker_api import create_app
from test_artifacts import PACKAGE, TOKEN, QuietHandler


def digest(value):
    return hashlib.sha256(encode_artifact(value)).hexdigest()


def make_request():
    row = {
        "vars": {"row_id": "switch-01", "protected": "unprojected"},
        "testCase": {"vars": {"metadata": {"row_id": "switch-01"}}},
        "provider": {"id": "local:fixture"},
        "promptId": "fixture-prompt",
        "response": {"output": "unprojected"},
        "gradingResult": {
            "componentResults": [
                {
                    "assertion": {"type": "contains", "metric": "grounded"},
                    "pass": True,
                    "score": 0.95,
                    "reason": "unprojected",
                },
                {"assertion": {"type": "equals", "metric": "route"}, "pass": True},
            ],
        },
    }
    export = {"results": {"version": 3, "results": [row]}}
    return {
        "export": export,
        "plan": {
            "schema": PLAN_SCHEMA,
            "source_sha256": digest(export),
            "prompt_id": "fixture-prompt",
            "provider_id": "local:fixture",
            "dataset": "switch",
            "dataset_kind": "golden",
            "eval_set": "checks",
            "threshold": 90,
            "evaluators": [
                {"name": "route", "metric_id": "string_equals", "threshold": 100},
                {"name": "grounded", "metric_id": "string_contains", "threshold": 90},
            ],
            "rows": [{"row_id": "switch-01", "evaluators": ["route", "grounded"]}],
        },
    }


def release_request(import_request, side):
    export, plan = import_request["export"], import_request["plan"]
    plan["source_sha256"] = digest(export)
    return {
        "schema": PROMPTFOO_PROJECTION_SCHEMA,
        "target": "switch",
        "origin": {
            "run_id": side,
            "behavior_checksum": digest(side),
            "instrument_commit": "judge-v1",
            "instrument_checksum": digest("instrument-source"),
        },
        "source": {
            "export": export,
            "report": import_promptfoo(import_request),
            "expected_plan_fingerprint": digest(plan),
        },
    }


def judge_receipt_request(metadata):
    imported = make_request()
    imported["plan"]["evaluators"][1]["metric_id"] = "llm_rubric"
    row = imported["export"]["results"]["results"][0]
    component = row["gradingResult"]["componentResults"][0]
    component["assertion"]["type"] = "llm-rubric"
    component["metadata"] = metadata
    row["response"]["output"] = {"judge_response_id": "from-model-output"}
    imported["plan"]["source_sha256"] = digest(imported["export"])
    return {
        "schema": "open-evals-promptfoo-judge-receipts-request-v1",
        "source": {
            "report": import_promptfoo(imported),
            "export": imported["export"],
            "expected_plan_fingerprint": digest(imported["plan"]),
        },
        "evaluator_views": {"grounded": "a" * 64},
    }


class PromptfooJudgeReceiptTests(unittest.TestCase):
    def test_replays_exact_export_and_omits_raw_prompt_and_model_metadata(self):
        prompt = "Fictional judge input with an answer key"
        request = judge_receipt_request({"renderedGradingPrompt": prompt})
        projected = project_promptfoo_judge_receipts(request)
        self.assertEqual(
            projected["receipts"],
            [
                {
                    "row_id": "switch-01",
                    "evaluator": "grounded",
                    "cached": False,
                    "source": "promptfoo-rendered-text-v1",
                    "sha256": hashlib.sha256(prompt.encode()).hexdigest(),
                }
            ],
        )
        self.assertNotIn(prompt, json.dumps(projected))
        self.assertNotIn("from-model-output", json.dumps(projected))
        with self.assertRaisesRegex(
            ArtifactError, "invalid_promptfoo_judge_receipt_scope"
        ):
            project_promptfoo_judge_receipts(
                {**request, "evaluator_views": {"route": "a" * 64}}
            )
        request["source"]["expected_plan_fingerprint"] = "0" * 64
        with self.assertRaisesRegex(ArtifactError, "promptfoo_expected_plan_mismatch"):
            project_promptfoo_judge_receipts(request)

    def test_runtime_digest_requires_selected_transport_and_fresh_view_for_case_pins(
        self,
    ):
        prompt = "Judge the fictional example."
        case = {"sha256": "b" * 64, "instrument_sha256": "c" * 64}
        metadata = {
            "renderedGradingPrompt": prompt,
            "provider_transport": "fixture_runtime",
            "provider_role": "judge",
            "judge_prompt_sha256": hashlib.sha256(prompt.encode()).hexdigest(),
            "judge_response_id": "fixture-response",
            "judge_case": {**case, "view_fingerprint": "a" * 64},
        }
        runtime = {"transport": "fixture_runtime", "receipt_source": "fixture-input-v1"}
        request = judge_receipt_request(metadata)
        with self.assertRaisesRegex(ArtifactError, "promptfoo_judge_receipt_missing"):
            project_promptfoo_judge_receipts(request)
        [live] = project_promptfoo_judge_receipts({**request, "runtime": runtime})[
            "receipts"
        ]
        self.assertEqual(live["case"], case)
        self.assertEqual(live["response_id"], "fixture-response")
        unbound = {**request, "runtime": runtime, "evaluator_views": {"grounded": None}}
        self.assertNotIn(
            "case", project_promptfoo_judge_receipts(unbound)["receipts"][0]
        )
        unrelated = {
            **request,
            "runtime": runtime,
            "evaluator_views": {"grounded": "d" * 64},
        }
        self.assertNotIn(
            "case", project_promptfoo_judge_receipts(unrelated)["receipts"][0]
        )
        cached = judge_receipt_request({**metadata, "cachedResponse": True})
        [retained] = project_promptfoo_judge_receipts({**cached, "runtime": runtime})[
            "receipts"
        ]
        self.assertTrue(retained["cached"])
        self.assertNotIn("case", retained)
        malformed = judge_receipt_request({**metadata, "cachedResponse": "true"})
        with self.assertRaisesRegex(
            ArtifactError, "invalid_promptfoo_judge_cache_marker"
        ):
            project_promptfoo_judge_receipts({**malformed, "runtime": runtime})
        mismatch = judge_receipt_request({**metadata, "judge_prompt_sha256": "0" * 64})
        with self.assertRaisesRegex(ArtifactError, "promptfoo_judge_receipt_missing"):
            project_promptfoo_judge_receipts({**mismatch, "runtime": runtime})


class PromptfooRuntimeResultTests(unittest.TestCase):
    def test_position_does_not_supply_the_id_for_a_sealed_runtime_row(self):
        from open_evals_engine.promptfoo_results import (
            output_items_from_promptfoo_results,
        )
        from open_evals_engine.result_normalization import (
            ResultNormalizationError,
            normalize_results,
        )

        export = [{"response": {"output": "Fictional response"}, "success": True}]
        self.assertEqual(
            output_items_from_promptfoo_results(export)[0]["row_id"], "row-1"
        )
        strict = output_items_from_promptfoo_results(export, allow_positional_ids=False)
        with self.assertRaisesRegex(ResultNormalizationError, "missing a row_id"):
            normalize_results(
                output_items=strict,
                expected_row_ids=("row-1",),
                dataset_name="fixture",
                dataset_kind="golden",
            )

    def test_reconciliation_retains_metric_and_evidence_identity_in_manifest_order(
        self,
    ):
        from open_evals_engine.contracts import MetricSpec
        from open_evals_engine.result_normalization import (
            ResultNormalizationError,
            normalize_results,
        )

        calls = []

        def judge_receipt(assertion, *, view_fingerprint):
            calls.append((assertion["name"], view_fingerprint))
            return {"sha256": "c" * 64}

        output = [
            {
                "row_id": "later",
                "results": [
                    {"name": "quality", "passed": False, "error": "grader unavailable"}
                ],
            },
            {
                "row_id": "first",
                "results": [{"name": "quality", "passed": True, "score": 0.9}],
            },
        ]
        arguments = {
            "expected_row_ids": ("first", "later"),
            "expected_evaluator_names": {"first": ("quality",), "later": ("quality",)},
            "dataset_name": "fixture",
            "dataset_kind": "golden",
            "evaluators": (MetricSpec(name="quality", metric_id="llm_rubric"),),
            "judge_receipt": judge_receipt,
        }
        metrics, rows = normalize_results(output_items=output, **arguments)
        self.assertEqual([row["row_id"] for row in rows], ["first", "later"])
        self.assertEqual(
            [metric.outcome for metric in metrics], ["passed", "failed_verifier"]
        )
        self.assertEqual(calls, [("quality", metrics[0].evidence_view_fingerprint)])
        self.assertEqual(rows[0]["assertions"][0]["judge_prompt"], {"sha256": "c" * 64})
        self.assertNotIn("judge_prompt", rows[1]["assertions"][0])
        self.assertEqual(metrics[0].metric_id, "llm_rubric")
        self.assertEqual(metrics[0].value, 90)
        with self.assertRaisesRegex(
            ResultNormalizationError, "sealed evaluator manifest"
        ):
            normalize_results(
                output_items=output,
                **{**arguments, "expected_evaluator_names": {"first": ("quality",)}},
            )

    def test_normalizes_live_results_and_retains_explicit_usage(self):
        from open_evals_engine.promptfoo_results import (
            extract_output_item_results,
            extract_usage_summary,
            output_items_from_promptfoo_results,
        )

        raw = {
            "results": {
                "results": [
                    {
                        "test_case": {"variables": {"metadata": {"row_id": "case-a"}}},
                        "response": {"output": "A fictional response"},
                        "grading_result": {
                            "component_results": {
                                "groundedness": {
                                    "assertionConfig": {"metric": "groundedness"},
                                    "output": '{"groundedness_score": 0.25, "confidence": 0.8}',
                                    "passed": False,
                                }
                            }
                        },
                        "tokenUsage": {"promptTokens": 10, "completionTokens": 4},
                        "cost": {"usd": 0.015},
                    }
                ]
            }
        }
        (item,) = output_items_from_promptfoo_results(raw)
        self.assertEqual(item["row_id"], "case-a")
        (result,) = extract_output_item_results(item)
        self.assertEqual(result["name"], "groundedness")
        self.assertEqual(result["score"], 25)
        self.assertEqual(result["confidence"], 80)
        self.assertIs(result["passed"], False)
        self.assertEqual(
            extract_usage_summary(raw),
            {"available": True, "tokens": 14, "cost_usd": 0.015},
        )
        self.assertEqual(
            extract_usage_summary([{"score": 1}]),
            {"available": False, "tokens": 0, "cost_usd": 0.0},
        )


class PromptfooImportTests(unittest.TestCase):
    def test_release_projection_binds_the_measured_cohort_and_instrument(self):
        baseline = make_request()
        baseline["plan"]["evaluators"][0]["critical"] = True
        baseline["export"].update(
            metadata={"promptfooVersion": "0.121.17"},
            config={
                "prompts": ["baseline prompt"],
                "description": "fixture instruments",
            },
            runtimeOptions={"repeat": 1},
        )
        before = project_release_run(release_request(baseline, "baseline"))
        candidate = deepcopy(baseline)
        candidate["plan"].update(prompt_id="candidate-prompt", provider_id="local:new")
        candidate["export"]["config"].update(
            prompts=["candidate prompt"], providers=["local:new"]
        )
        row = candidate["export"]["results"]["results"][0]
        row.update(
            promptId="candidate-prompt",
            provider={"id": "local:new"},
            response={"output": "candidate-sensitive"},
        )
        row["gradingResult"]["componentResults"][1]["pass"] = False

        projected = release_request(candidate, "candidate")
        after = project_release_run(projected)
        self.assertEqual(before["protocol_checksum"], after["protocol_checksum"])
        self.assertNotIn(b"candidate-sensitive", encode_artifact(after))
        comparison = {
            "schema": RELEASE_PLAN_SCHEMA,
            "absolute_threshold": 0,
            "maximum_regression": 100,
            "baseline": before,
            "candidate": after,
        }
        record = compare_release_runs(comparison)
        self.assertEqual(record["report"]["critical_regressions"], 1)
        self.assertIn("critical_row_regression", record["report"]["reasons"])
        self.assertTrue(verify_release_comparison(record)["verified"])
        projected["source"]["expected_plan_fingerprint"] = digest("different-plan")
        with self.assertRaisesRegex(ArtifactError, "promptfoo_expected_plan_mismatch"):
            project_release_run(projected)

        for edit in ("inputs", "rubric", "configuration", "version", "gate", "runtime"):
            with self.subTest(edit=edit):
                alternate = deepcopy(candidate)
                raw = alternate["export"]
                row = raw["results"]["results"][0]
                if edit == "inputs":
                    row["testCase"]["vars"]["input"] = "a different input"
                elif edit == "rubric":
                    row["gradingResult"]["componentResults"][0]["assertion"][
                        "value"
                    ] = "a different criterion"
                elif edit == "configuration":
                    raw["config"]["defaultTest"] = {
                        "options": {"rubricPrompt": "another prompt"}
                    }
                elif edit == "version":
                    raw["metadata"]["promptfooVersion"] = "0.124.0"
                elif edit == "runtime":
                    raw["runtimeOptions"]["repeat"] = 2
                else:
                    alternate["plan"]["threshold"] = 91
                projection = project_release_run(
                    release_request(alternate, "candidate")
                )
                with self.assertRaisesRegex(
                    ArtifactError, "release_instrument_or_protocol_mismatch"
                ):
                    compare_release_runs({**comparison, "candidate": projection})

        row = candidate["export"]["results"]["results"][0]
        row["gradingResult"] = None
        with self.assertRaisesRegex(ArtifactError, "release_run_has_unusable_evidence"):
            project_release_run(release_request(candidate, "candidate"))

    def test_projects_only_scores_and_recomputes_verdicts(self):
        value = make_request()
        report = import_promptfoo(value)
        self.assertEqual(report["decision"], "pass")
        self.assertEqual([item["value"] for item in report["results"]], [100, 95])
        self.assertNotIn(b"unprojected", encode_artifact(report))
        self.assertEqual(report["plan_fingerprint"], digest(value["plan"]))
        self.assertTrue(
            verify_promptfoo(
                {
                    "report": report,
                    "export": value["export"],
                    "expected_plan_fingerprint": digest(value["plan"]),
                }
            )["verified"]
        )

        row = value["export"]["results"]["results"][0]
        grounded = row["gradingResult"]["componentResults"][0]
        grounded["score"] = 0.89
        with self.assertRaisesRegex(ArtifactError, "source_fingerprint_mismatch"):
            import_promptfoo(value)
        value["plan"]["source_sha256"] = digest(value["export"])
        self.assertEqual(import_promptfoo(value)["decision"], "soft_fail")

        grounded["metadata"] = {"graderError": "unprojected"}
        value["plan"]["source_sha256"] = digest(value["export"])
        report = import_promptfoo(value)
        self.assertEqual(report["decision"], "hard_fail")
        self.assertEqual(report["results"][1]["outcome"], "failed_verifier")
        self.assertIsNone(report["results"][1]["value"])
        self.assertNotIn(b"unprojected", encode_artifact(report))

        grounded.pop("metadata")
        grounded.update(score=0, **{"pass": False})
        row.update(error="unprojected", failureReason=1)
        value["plan"]["source_sha256"] = digest(value["export"])
        report = import_promptfoo(value)
        self.assertEqual(report["results"][1]["outcome"], "failed_task")
        self.assertEqual(report["results"][1]["value"], 0)

        row["failureReason"] = 2
        value["plan"]["source_sha256"] = digest(value["export"])
        self.assertEqual(import_promptfoo(value)["uncovered_rows"], ["switch-01"])

        row["gradingResult"] = None
        row["failureReason"] = 1
        value["plan"]["source_sha256"] = digest(value["export"])
        report = import_promptfoo(value)
        self.assertEqual(report["gates"]["rows"]["row_count"], 0)
        self.assertEqual(report["uncovered_rows"], ["switch-01"])

    def test_rejects_mismatched_identities_even_with_matching_source_hash(self):
        for change, error in (
            (lambda row: row["vars"].update(row_id="other"), "row_identity"),
            (lambda row: row.update(promptId="other"), "arm_mismatch"),
            (lambda row: row["provider"].update(id="other"), "arm_mismatch"),
            (
                lambda row: row["gradingResult"]["componentResults"].pop(),
                "evaluators_do_not_match",
            ),
            (
                lambda row: row["gradingResult"]["componentResults"][0][
                    "assertion"
                ].update(metric="route"),
                "grader_identity_conflict",
            ),
            (
                lambda row: row["gradingResult"]["componentResults"][0][
                    "assertion"
                ].update(type="llm-rubric"),
                "metric_implementation_mismatch",
            ),
            (
                lambda row: row["gradingResult"]["componentResults"][0].update(
                    score=True
                ),
                "invalid_metric_threshold_or_weight",
            ),
        ):
            with self.subTest(error=error):
                request = make_request()
                change(request["export"]["results"]["results"][0])
                request["plan"]["source_sha256"] = digest(request["export"])
                with self.assertRaisesRegex(ArtifactError, error):
                    import_promptfoo(request)

    def test_improvement_evidence_distinguishes_rubric_failure_from_missing_grading(
        self,
    ):
        request = make_request()
        evaluator = request["plan"]["evaluators"][1]
        evaluator.update(metric_id="llm_rubric", critical=True)
        export = request["export"]
        row = export["results"]["results"][0]
        component = row["gradingResult"]["componentResults"][0]
        component["assertion"]["type"] = "llm-rubric"
        component["score"] = 0.86

        def verified_input():
            request["plan"]["source_sha256"] = digest(export)
            return {
                "report": import_promptfoo(request),
                "export": export,
                "expected_plan_fingerprint": digest(request["plan"]),
            }

        source = verified_input()
        proposal = prepare_improvement_evidence(source)
        self.assertEqual(
            proposal["source_run_fingerprint"], source["report"]["fingerprint"]
        )
        self.assertEqual(
            proposal["evidence"]["low_rows"],
            [{"row_id": "switch-01", "score": 93, "critical_failures": ["grounded"]}],
        )
        self.assertNotIn(b"unprojected", encode_artifact(proposal))
        with self.assertRaisesRegex(ArtifactError, "unsupported_record_schema"):
            prepare_improvement_evidence(source["report"])
        with self.assertRaisesRegex(ArtifactError, "promptfoo_expected_plan_mismatch"):
            prepare_improvement_evidence(
                {**source, "expected_plan_fingerprint": "0" * 64}
            )
        altered = deepcopy(source)
        altered["report"]["gates"]["rows"]["rows"][0]["passed"] = True
        with self.assertRaisesRegex(ArtifactError, "promptfoo_report_replay_mismatch"):
            prepare_improvement_evidence(altered)
        component["metadata"] = {"graderError": "unprojected"}
        with self.assertRaisesRegex(ArtifactError, "requires_complete_scored_evidence"):
            prepare_improvement_evidence(verified_input())
        row["failureReason"] = 2
        with self.assertRaisesRegex(ArtifactError, "requires_complete_scored_evidence"):
            prepare_improvement_evidence(verified_input())

    def test_node_cli_and_http_match_and_verify_the_original_plan(self):
        request = make_request()
        request["plan"]["evaluators"][1]["threshold"] = 96
        body = encode_artifact(request)
        environment = {**os.environ, "PYTHONPATH": str(PACKAGE / "src")}
        with patch.dict(os.environ, environment, clear=True):
            app = create_app(TOKEN)
        command = [
            "node",
            "apps/cli/bin/open-evals.mjs",
            "engine",
            "promptfoo-import",
            "-",
        ]
        cli = subprocess.run(
            command,
            cwd=PACKAGE.parents[1],
            input=body,
            env={**environment, "OPEN_EVALS_PYTHON": sys.executable},
            capture_output=True,
            timeout=12,
        )
        self.assertEqual(cli.returncode, 3, cli.stderr.decode())
        report = json.loads(cli.stdout)
        self.assertEqual(report["decision"], "soft_fail")

        with make_server("127.0.0.1", 0, app, handler_class=QuietHandler) as server:
            service = Thread(
                target=server.serve_forever, kwargs={"poll_interval": 0.01}
            )
            service.start()

            def send(path, data):
                wire = Request(
                    f"http://127.0.0.1:{server.server_port}/v1/imports/promptfoo{path}",
                    data=data,
                    headers={
                        "Authorization": f"Bearer {TOKEN}",
                        "Content-Type": "application/json",
                    },
                )
                with urlopen(wire, timeout=8) as response:
                    return response.read()

            try:
                self.assertEqual(send("", body), cli.stdout)
                replay = {
                    "report": report,
                    "export": request["export"],
                    "expected_plan_fingerprint": digest(request["plan"]),
                }
                self.assertEqual(
                    json.loads(send("/verify", encode_artifact(replay))),
                    {
                        "verified": True,
                        "fingerprint": report["fingerprint"],
                        "decision": "soft_fail",
                    },
                )
                substituted = deepcopy(request)
                substituted["plan"]["evaluators"][1]["threshold"] = 90
                replay["report"] = import_promptfoo(substituted)
                with self.assertRaises(HTTPError) as error:
                    send("/verify", encode_artifact(replay))
                self.assertEqual(error.exception.code, 422)
                replay["report"] = report
                report["decision"] = "pass"
                with self.assertRaises(HTTPError) as error:
                    send("/verify", encode_artifact(replay))
                self.assertEqual(error.exception.code, 422)
            finally:
                server.shutdown()
                service.join(timeout=2)
