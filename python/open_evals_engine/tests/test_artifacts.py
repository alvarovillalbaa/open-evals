"""The CLI and self-hosted API reproduce the canonical engine result."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from wsgiref.simple_server import WSGIRequestHandler, make_server

from open_evals_engine.artifacts import (
    PLAN_BYTES,
    SPAN_PLAN_SCHEMA,
    SPAN_RECORD_SCHEMA,
    ArtifactError,
    encode_artifact,
    execute_plan,
    parse_artifact,
    report_record,
    validate_evaluators,
    verify_record,
)
from open_evals_engine.calibration.matrix_source import prepare_matrix_calibration
from open_evals_engine.comparison.release import (
    PLAN_SCHEMA as RELEASE_PLAN_SCHEMA,
    compare_release_runs,
    project_release_run,
    verify_release_comparison,
)
from open_evals_engine.improvement_evidence import prepare_improvement_evidence
from open_evals_engine.matrix import evaluate_core_metrics
from open_evals_engine.production_snapshot import (
    run_production_snapshot,
    seal_production_snapshot,
    verify_production_snapshot,
)
from open_evals_engine.worker_api import create_app

PACKAGE = Path(__file__).resolve().parents[1]
PLAN = PACKAGE / "examples" / "deterministic-plan.json"
BATCHED_PLAN = PACKAGE / "examples" / "batched-plan.json"
RETRIEVAL_PLAN = PACKAGE / "examples" / "retrieval-quality-plan.json"
LITERAL_TEXT_PLAN = PACKAGE / "examples" / "literal-text-plan.json"
TEMPORAL_PLAN = PACKAGE / "examples" / "temporal-bounds-plan.json"
TOKEN = "test-token-only-not-a-real-credential"


def literal_field_plan() -> dict:
    plan = json.loads(LITERAL_TEXT_PLAN.read_bytes())
    row = plan["rows"][0]
    row["output"] = {"reply": {"output_text": row["output"]}}
    plan["rows"] = [row]
    for evaluator, metric in zip(
        plan["evaluators"],
        ("text_field_equals", "text_field_contains"),
        strict=True,
    ):
        evaluator["metric_id"] = metric
        evaluator["params"] = {"path": "reply.output_text"}
    return plan


def span_plan() -> dict:
    trace = [
        {"id": "before", "type": "tool_call", "name": "send_message"},
        {"id": "start", "type": "agent_start", "name": "onboarding"},
        {"id": "lookup", "type": "tool_call", "name": "lookup", "parent_id": "start"},
        {"id": "final", "type": "tool_call", "name": "validate", "parent_id": "lookup"},
    ]
    return {
        "schema": SPAN_PLAN_SCHEMA,
        "dataset": "span-fixtures",
        "dataset_kind": "synthetic_seed",
        "eval_set": "review-window",
        "threshold": 100,
        "unit": {
            "kind": "trace_span",
            "selector": {
                "trace_id": "turn-01",
                "start_event_id": "start",
                "end_event_id": "lookup",
                "include_causal_descendants": True,
            },
        },
        "evaluators": [
            {
                "name": "ordered-tools",
                "metric_id": "trajectory_tool_sequence",
                "threshold": 100,
                "params": {"expected": ["lookup", "validate"], "strict": True},
            },
            {
                "name": "read-only",
                "metric_id": "trajectory_tool_not_used",
                "threshold": 100,
                "critical": True,
                "hard_fail_below": 100,
                "params": {"tool": "send_message", "trace": "$trace"},
            },
        ],
        "rows": [
            {
                "row_id": "fixture-01",
                "input": "Check the profile.",
                "output": "Reviewed.",
                "trace": [{**event, "trace_id": "turn-01"} for event in trace],
            }
        ],
    }


class QuietHandler(WSGIRequestHandler):
    def log_message(self, *args: object) -> None:
        pass


class ArtifactTests(unittest.TestCase):
    def plan(self) -> dict:
        return json.loads(PLAN.read_bytes())

    def test_trace_span_grades_only_selected_tool_calls_and_causal_descendants(self):
        plan = span_plan()
        record = execute_plan(plan)
        self.assertEqual(record["schema"], SPAN_RECORD_SCHEMA)
        self.assertEqual(record["decision"], "pass")
        self.assertEqual([result["value"] for result in record["results"]], [100, 100])
        trace = plan["rows"][0]["trace"]
        self.assertEqual(
            record["trace_spans"],
            [
                {
                    "row_id": "fixture-01",
                    "source_trace_fingerprint": hashlib.sha256(
                        encode_artifact(trace)
                    ).hexdigest(),
                    "tool_event_ids": ["lookup", "final"],
                },
            ],
        )
        self.assertTrue(verify_record(record)["verified"])

        tampered = deepcopy(record)
        tampered["trace_spans"][0]["tool_event_ids"].append("before")
        tampered.pop("fingerprint")
        tampered["fingerprint"] = hashlib.sha256(encode_artifact(tampered)).hexdigest()
        with self.assertRaisesRegex(ArtifactError, "record_replay_mismatch"):
            verify_record(tampered)

        literal_id = deepcopy(plan)
        literal_id["rows"][0]["trace"][2]["id"] = "None"
        literal_id["rows"][0]["trace"][3]["parent_id"] = "None"
        literal_id["unit"]["selector"]["end_event_id"] = "None"
        self.assertEqual(
            execute_plan(literal_id)["trace_spans"][0]["tool_event_ids"],
            ["None", "final"],
        )

        plan["unit"]["selector"]["start_event_id"] = "before"
        control = execute_plan(plan)
        self.assertEqual(control["decision"], "hard_fail")
        self.assertEqual(control["results"][1]["value"], 0)
        self.assertTrue(verify_record(control)["verified"])

    def test_trace_span_can_prove_absence_of_tools_after_selecting_real_events(self):
        plan = span_plan()
        plan["unit"]["selector"] = {"include_event_types": ["agent_start"]}
        plan["evaluators"] = plan["evaluators"][1:]
        record = execute_plan(plan)
        self.assertEqual(record["trace_spans"][0]["tool_event_ids"], [])
        self.assertEqual(record["decision"], "pass")
        plan["unit"]["selector"] = {"phase_labels": ["missing"]}
        with self.assertRaisesRegex(ArtifactError, "matrix_span_empty"):
            execute_plan(plan)

    def test_trace_span_rejects_ambiguous_evidence_and_trace_overrides(self):
        controls = (
            (
                "selector flag",
                "invalid_matrix_span_selector",
                lambda plan: plan["unit"]["selector"].update(
                    include_causal_descendants="true"
                ),
            ),
            (
                "unknown bound",
                "matrix_span_bound_unavailable",
                lambda plan: plan["unit"]["selector"].update(end_event_id="unrecorded"),
            ),
            (
                "trace identity",
                "matrix_span_trace_id_mismatch",
                lambda plan: plan["rows"][0]["trace"][0].update(trace_id="other"),
            ),
            (
                "duplicate id",
                "duplicate_matrix_span_event_id",
                lambda plan: plan["rows"][0]["trace"][0].update(id="start"),
            ),
            (
                "malformed call",
                "invalid_matrix_span_tool_call",
                lambda plan: plan["rows"][0]["trace"][2].update(arguments=[]),
            ),
            (
                "alternate trace",
                "matrix_span_trace_override_forbidden",
                lambda plan: plan["evaluators"][1]["params"].update(trace="$history"),
            ),
        )
        for label, code, change in controls:
            with self.subTest(label=label), self.assertRaisesRegex(ArtifactError, code):
                plan = span_plan()
                change(plan)
                execute_plan(plan)

    def test_release_protocol_distinguishes_span_selection_from_trace_observations(
        self,
    ):
        plan = span_plan()
        candidate = deepcopy(plan)
        candidate["rows"][0]["trace"][0]["name"] = "different-call-outside-span"
        baseline = project_release_run(self.release_projection(plan, "baseline"))
        measured = project_release_run(self.release_projection(candidate, "candidate"))
        self.assertEqual(
            compare_release_runs(self.release_plan(baseline, measured))["decision"],
            "pass",
        )
        candidate["unit"]["selector"]["start_event_id"] = "lookup"
        changed = project_release_run(self.release_projection(candidate, "candidate"))
        with self.assertRaisesRegex(
            ArtifactError, "release_instrument_or_protocol_mismatch"
        ):
            compare_release_runs(self.release_plan(baseline, changed))

    def test_span_selector_is_part_of_the_calibration_instrument(self):
        before, after = span_plan(), span_plan()
        before["eval_set"], after["eval_set"] = "first", "second"
        request = {
            "check": "stability",
            "threshold": 1,
            "evaluator": "read-only",
            "pairs": [{"baseline": before, "candidate": after}],
        }
        original = prepare_matrix_calibration(request)
        after["unit"]["selector"]["start_event_id"] = "lookup"
        changed = prepare_matrix_calibration(request)
        self.assertEqual(original["protocol"]["rows"], changed["protocol"]["rows"])
        self.assertNotEqual(
            original["protocol"]["instruments"]["candidate"],
            changed["protocol"]["instruments"]["candidate"],
        )

    def test_reviewed_snapshot_authenticates_the_full_trace_before_scoped_grading(self):
        plan = span_plan()
        plan["dataset_kind"] = "real_world_snapshot"
        row = plan["rows"][0]
        row["metadata"] = {
            "source_invocation_id": "synthetic-invocation",
            "source_invocation_checksum": "a" * 64,
        }
        manifest = seal_production_snapshot(
            {
                "window_id": "synthetic-window",
                "review_sha256": "b" * 64,
                "sources": [{"id": "synthetic-invocation", "checksum": "a" * 64}],
                "rows": plan["rows"],
            }
        )
        pin = manifest["fingerprint"]
        request = {
            "manifest": manifest,
            "expected_manifest_fingerprint": pin,
            "plan": plan,
        }
        sealed = run_production_snapshot(request)
        self.assertEqual(sealed["decision"], "pass")
        self.assertTrue(
            verify_production_snapshot(
                {"record": sealed, "expected_manifest_fingerprint": pin}
            )["verified"]
        )
        row["trace"][0]["name"] = "edited-outside-evaluation-span"
        with self.assertRaisesRegex(
            ArtifactError, "snapshot_reviewed_content_mismatch"
        ):
            run_production_snapshot(request)

    def gsm8k_plan(self) -> dict:
        return {
            "schema": "open-evals-engine-plan-v1",
            "dataset": "gsm8k-fixture",
            "dataset_kind": "benchmark",
            "eval_set": "reference-format",
            "threshold": 100,
            "evaluators": [
                {"name": "answer", "metric_id": "gsm8k_exact_match", "threshold": 100}
            ],
            "rows": [
                {
                    "row_id": "fixture-01",
                    "input": "What is the reported balance?",
                    "expected": "Reference notes.\n#### -1,234.50",
                    "output": "#### -1234.50",
                }
            ],
        }

    def test_gsm8k_uses_the_first_marked_answer_and_exact_reference_format(self):
        plan = self.gsm8k_plan()
        pins = validate_evaluators({"evaluators": plan["evaluators"]})[
            "implementations"
        ]
        self.assertEqual(pins[0]["implementation_id"], "core:gsm8k_exact_match")
        self.assertEqual(pins[0]["version"], 1)
        for answer, score in (
            ("#### -1234.50", 100),
            ("#### -1,234.50 dollars\n#### 4", 100),
            ("#### 4\n#### -1234.50", 0),
            ("#### -1234.5", 0),
            ("-1234.50", 0),
            ({"answer": "#### -1234.50"}, 0),
        ):
            with self.subTest(answer=answer):
                plan["rows"][0]["output"] = answer
                run = execute_plan(plan)
                self.assertEqual(run["results"][0]["value"], score)
                self.assertEqual(run["results"][0]["passed"], score == 100)
                self.assertTrue(verify_record(run)["verified"])

    def test_gsm8k_rejects_bad_answer_keys_and_reference_overrides(self):
        plan = self.gsm8k_plan()
        for reference in ("-1234.50", None, {"answer": "#### -1234.50"}, "#### ."):
            with self.subTest(reference=reference):
                plan["rows"][0]["expected"] = reference
                with self.assertRaisesRegex(ArtifactError, "invalid_gsm8k_reference"):
                    execute_plan(plan)
        plan["evaluators"][0]["params"] = {"reference": "#### -1234.50"}
        with self.assertRaisesRegex(
            ArtifactError, "gsm8k_reference_override_forbidden"
        ):
            validate_evaluators({"evaluators": plan["evaluators"]})

    def release_projection(self, plan: dict, arm: str) -> dict:
        return {
            "schema": "open-evals-release-projection-v1",
            "target": "confirmations",
            "origin": {
                "run_id": arm,
                "behavior_checksum": {"baseline": "a", "candidate": "b"}[arm] * 64,
                "instrument_commit": "same-instrument",
                "instrument_checksum": "c" * 64,
            },
            "record": execute_plan(plan),
        }

    def release_plan(self, baseline: dict, candidate: dict) -> dict:
        return {
            "schema": RELEASE_PLAN_SCHEMA,
            "baseline": baseline,
            "candidate": candidate,
            "absolute_threshold": 80,
            "maximum_regression": 2,
        }

    def test_release_projection_requires_the_exact_replayed_protocol(self) -> None:
        baseline_plan = self.plan()
        candidate_plan = self.plan()
        candidate_plan["rows"].reverse()
        before = project_release_run(self.release_projection(baseline_plan, "baseline"))
        after = project_release_run(
            self.release_projection(candidate_plan, "candidate")
        )
        plan = self.release_plan(before, after)
        self.assertEqual(compare_release_runs(plan)["decision"], "pass")
        self.assertTrue(
            verify_release_comparison(compare_release_runs(plan))["verified"]
        )
        unchanged_measurements = project_release_run(
            self.release_projection(baseline_plan, "candidate")
        )
        self.assertEqual(
            before["result_checksum"], unchanged_measurements["result_checksum"]
        )
        self.assertEqual(
            compare_release_runs(self.release_plan(before, unchanged_measurements))[
                "decision"
            ],
            "pass",
        )
        for key in ("input", "expected", "history", "metadata"):
            with self.subTest(key=key):
                changed = deepcopy(candidate_plan)
                changed["rows"][0][key] = {
                    "metadata": {"source": "different"},
                    "history": ["different"],
                }.get(key, "different")
                plan["candidate"] = project_release_run(
                    self.release_projection(changed, "candidate")
                )
                with self.assertRaisesRegex(
                    ArtifactError, "release_instrument_or_protocol_mismatch"
                ):
                    compare_release_runs(plan)
        edited = self.release_projection(candidate_plan, "candidate")
        edited["record"]["gates"]["eval_set"]["score"] -= 1
        with self.assertRaisesRegex(ArtifactError, "record_replay_mismatch"):
            project_release_run(edited)
        del candidate_plan["rows"][0]["expected"]
        with self.assertRaisesRegex(ArtifactError, "release_run_has_unusable_evidence"):
            project_release_run(self.release_projection(candidate_plan, "candidate"))

    def test_release_reports_failed_gates_and_rejects_incomplete_pairs(self) -> None:
        candidate = self.plan()
        candidate["rows"][0]["trace"].append({"name": "send_message"})
        before = project_release_run(self.release_projection(self.plan(), "baseline"))
        after = project_release_run(self.release_projection(candidate, "candidate"))
        plan = self.release_plan(before, after)
        report = compare_release_runs(plan)["report"]
        self.assertEqual(report["paired_rows"], 2)
        self.assertEqual(report["regression_count"], 1)
        self.assertEqual(report["critical_regressions"], 1)
        self.assertIn("critical_row_regression", report["reasons"])
        self.assertIn("candidate_gate_failed", report["reasons"])
        self.assertNotIn("Arrival confirmed", json.dumps(report))
        for name, value, problem in (
            (
                "instrument_checksum",
                "f" * 64,
                "release_instrument_or_protocol_mismatch",
            ),
            (
                "behavior_checksum",
                before["behavior_checksum"],
                "release_requires_distinct_run_and_behavior",
            ),
            (
                "executed_row_ids",
                ["confirmation-1"] * 2,
                "release_rows_do_not_match_manifest",
            ),
            (
                "rows",
                [{**row, "passed": None} for row in after["rows"]],
                "invalid_release_row_verdict",
            ),
        ):
            with (
                self.subTest(field=name),
                self.assertRaisesRegex(ArtifactError, problem),
            ):
                compare_release_runs({**plan, "candidate": {**after, name: value}})
        record = compare_release_runs(plan)
        record["report"]["critical_regressions"] = 0
        del record["fingerprint"]
        record["fingerprint"] = hashlib.sha256(encode_artifact(record)).hexdigest()
        with self.assertRaisesRegex(
            ArtifactError, "release_comparison_replay_mismatch"
        ):
            verify_release_comparison(record)

    def test_improvement_evidence_replays_gates_without_carrying_case_content(self):
        plan = self.plan()
        plan["rows"][0]["trace"].append({"name": "send_message"})
        record = execute_plan(plan)
        result = prepare_improvement_evidence(record)
        raw = encode_artifact(result) + b"\n"
        self.assertEqual(result["source_run_fingerprint"], record["fingerprint"])
        self.assertEqual(result["evidence"]["passed_rows"], 1)
        self.assertEqual(len(result["evidence"]["low_rows"]), 1)
        self.assertNotIn(encode_artifact(plan["rows"][0]["input"]), raw)
        self.assertNotIn(b"send_message", raw)

        partial = execute_plan(json.loads(BATCHED_PLAN.read_text(encoding="utf-8")))
        self.assertTrue(partial["unexecuted_row_ids"])
        with self.assertRaisesRegex(ArtifactError, "requires_complete_scored_evidence"):
            prepare_improvement_evidence(partial)
        edited = deepcopy(record)
        edited["gates"]["rows"]["rows"][0]["weighted_score"] = 999
        with self.assertRaisesRegex(ArtifactError, "record_replay_mismatch"):
            prepare_improvement_evidence(edited)

        executable = PACKAGE.parents[1] / "apps/cli/bin/open-evals.mjs"
        command = subprocess.run(
            ["node", str(executable), "engine", "improvement-evidence", "-"],
            input=encode_artifact(record),
            capture_output=True,
            env={**os.environ, "OPEN_EVALS_PYTHON": sys.executable},
            timeout=20,
            check=True,
        )
        self.assertEqual(command.stdout, raw)
        with make_server(
            "127.0.0.1", 0, create_app(TOKEN), handler_class=QuietHandler
        ) as server:
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                url = f"http://127.0.0.1:{server.server_port}/v1/improvement/evidence"
                headers = {
                    "Authorization": f"Bearer {TOKEN}",
                    "Content-Type": "application/json",
                }
                with urlopen(
                    Request(url, data=encode_artifact(record), headers=headers),
                    timeout=20,
                ) as response:
                    self.assertEqual(response.getheader("Cache-Control"), "no-store")
                    self.assertEqual(response.read(), raw)
                with self.assertRaises(HTTPError) as exc:
                    urlopen(
                        Request(url, data=encode_artifact(edited), headers=headers),
                        timeout=20,
                    )
                self.assertEqual(exc.exception.code, 422)
            finally:
                server.shutdown()
                thread.join(timeout=5)

    def test_release_cli_api_and_replay_agree(self) -> None:
        candidate = self.plan()
        candidate["rows"][0]["trace"].append({"name": "send_message"})
        before = self.release_projection(self.plan(), "baseline")
        after = self.release_projection(candidate, "candidate")
        plan = self.release_plan(
            project_release_run(before), project_release_run(after)
        )
        args = [sys.executable, "-P", "-B", "-m", "open_evals_engine"]
        executable = PACKAGE.parents[1] / "apps/cli/bin/open-evals.mjs"
        if shutil.which("node") and executable.is_file():
            args = ["node", str(executable), "engine"]
        command = subprocess.run(
            [*args, "release-compare", "-"],
            input=encode_artifact(plan),
            capture_output=True,
            env={**os.environ, "OPEN_EVALS_PYTHON": sys.executable},
            timeout=20,
        )
        self.assertEqual(command.returncode, 3, command.stderr)
        expected = compare_release_runs(plan)
        self.assertEqual(json.loads(command.stdout), expected)
        with make_server(
            "127.0.0.1", 0, create_app(TOKEN), handler_class=QuietHandler
        ) as server:
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:

                def post(route: str, body: dict) -> bytes:
                    request = Request(
                        f"http://127.0.0.1:{server.server_port}/v1/release/{route}",
                        data=encode_artifact(body),
                        headers={
                            "Authorization": f"Bearer {TOKEN}",
                            "Content-Type": "application/json",
                        },
                    )
                    with urlopen(request, timeout=20) as response:
                        self.assertEqual(response.headers["Cache-Control"], "no-store")
                        return response.read()

                self.assertEqual(json.loads(post("project", before)), plan["baseline"])
                self.assertEqual(post("compare", plan), command.stdout)
                self.assertEqual(
                    json.loads(post("verify", expected)),
                    verify_release_comparison(expected),
                )
                expected["decision"] = "pass"
                with self.assertRaises(HTTPError) as exc:
                    post("verify", expected)
                self.assertEqual(exc.exception.code, 422)
                exc.exception.close()
            finally:
                server.shutdown()
                thread.join()

    def test_matches_matrix_and_persists_critical_failure(self) -> None:
        plan = self.plan()
        plan["rows"][0]["trace"].append({"name": "send_message"})
        record = execute_plan(plan)
        self.assertEqual(record["decision"], "hard_fail")
        self.assertEqual(
            [
                (result["row_id"], result["value"], result["metric_implementation_id"])
                for result in record["results"]
            ],
            [
                ("confirmation-1", 100, "core:rouge_l"),
                ("confirmation-1", 0, "core:trajectory_tool_not_used"),
                ("confirmation-2", 100, "core:rouge_l"),
                ("confirmation-2", 100, "core:trajectory_tool_not_used"),
            ],
        )
        self.assertEqual(
            record["gates"]["rows"]["rows"][0]["critical_failures"], ["read-only"]
        )
        self.assertEqual(record["gates"]["dataset"]["score"], 50)
        self.assertEqual(record["results"][0]["dataset_kind"], "synthetic_seed")
        self.assertTrue(verify_record(record)["verified"])

    def test_literal_text_uses_captured_strings_and_replays(self) -> None:
        plan = json.loads(LITERAL_TEXT_PLAN.read_bytes())
        record = execute_plan(plan)
        self.assertEqual(
            {
                (row["row_id"], row["metric_implementation_id"]): row["value"]
                for row in record["results"]
            },
            {
                (row_id, f"core:{metric}"): value
                for row_id, exact, substring in (
                    ("exact", 100, 100),
                    ("substring", 0, 100),
                    ("case", 0, 0),
                    ("whitespace", 0, 100),
                    ("unicode", 0, 0),
                    ("literal", 0, 100),
                    ("regex-lookalike", 0, 0),
                )
                for metric, value in (
                    ("text_equals", exact),
                    ("text_contains", substring),
                )
            },
        )
        self.assertTrue(verify_record(record)["verified"])

    def test_literal_text_keeps_invalid_references_distinct_from_mismatches(
        self,
    ) -> None:
        plan = json.loads(LITERAL_TEXT_PLAN.read_bytes())
        row = plan["rows"][0]
        plan["rows"] = [row]
        for output, expected, scores in (
            ("", "", [100, None]),
            (None, "", [0, None]),
            ("confirmed", None, [None, None]),
            ("confirmed", {"text": "confirmed"}, [None, None]),
            ({"output_json": "confirmed"}, "confirmed", [0, 0]),
            (123, "123", [0, 0]),
        ):
            with self.subTest(output=output, expected=expected):
                row.update(output=output, expected=expected)
                record = execute_plan(plan)
                self.assertEqual(
                    [result["value"] for result in record["results"]], scores
                )
                self.assertNotEqual(record["decision"], "pass")
                self.assertTrue(verify_record(record)["verified"])

        row.update(
            output="confirmed", expected="departed", metadata={"label": "confirmed"}
        )
        for evaluator in plan["evaluators"]:
            evaluator["params"] = {"reference": "$metadata.label"}
        record = execute_plan(plan)
        self.assertEqual([result["value"] for result in record["results"]], [100, 100])
        self.assertEqual(record["decision"], "pass")

    def test_literal_field_scores_only_the_selected_captured_value(self) -> None:
        plan = literal_field_plan()
        row = plan["rows"][0]
        for reply, scores in (
            ({"output_text": "confirmed"}, [100, 100]),
            ({"output_text": "confirmed "}, [0, 100]),
            ({"output_text": ["confirmed"]}, [0, 0]),
            ({"other_text": "confirmed"}, [None, None]),
        ):
            with self.subTest(reply=reply):
                row["output"] = {
                    "reply": reply,
                    "output_json": {"output_text": "confirmed"},
                }
                record = execute_plan(plan)
                self.assertEqual(
                    [result["value"] for result in record["results"]], scores
                )
                self.assertEqual(
                    [result["outcome"] for result in record["results"]],
                    ["invalid_protocol" if value is None else None for value in scores],
                )
                self.assertTrue(verify_record(record)["verified"])
                self.assertEqual(record["decision"] == "pass", scores == [100, 100])

    def test_temporal_bounds_compare_calendar_days_and_offset_instants(self):
        plan = json.loads(TEMPORAL_PLAN.read_bytes())
        row = plan["rows"][0]
        for overrides, scores in (
            ({}, [100, 100]),
            ({"starts_at": "2028-02-29T23:45:00Z"}, [100, 100]),
            ({"starts_at": "2028-02-29T23:45:00.000001Z"}, [100, 0]),
            ({"starts_at": "2028-02-29T23:14:59.999999Z"}, [100, 0]),
            ({"starts_at": "2028-03-01T00:15:00"}, [100, 0]),
            ({"starts_at": "2028-02-29T23:15:00.0000001Z"}, [100, 0]),
            ({"starts_at": "2028-02-29T23:15:00+00:65"}, [100, 0]),
            ({"starts_at": "2028-02-29"}, [100, 0]),
            ({"starts_at": None}, [100, 0]),
            ({"local_date": "2028-02-30"}, [0, 100]),
            ({"local_date": "2028-03-01T00:00:00Z"}, [0, 100]),
        ):
            with self.subTest(overrides=overrides):
                row["output"] = json.dumps(
                    {
                        "appointment": {
                            "local_date": "2028-03-01",
                            "starts_at": "2028-03-01T00:15:00+01:00",
                            **overrides,
                        }
                    }
                )
                record = execute_plan(plan)
                self.assertEqual(
                    [result["value"] for result in record["results"]], scores
                )
                self.assertEqual(
                    {
                        result["metric_implementation_id"]
                        for result in record["results"]
                    },
                    {"core:temporal_within"},
                )
                self.assertTrue(verify_record(record)["verified"])
        for params, score in (
            ({"minimum": "2028-02-29"}, 100),
            ({"maximum": "2028-02-28"}, 0),
        ):
            plan["evaluators"] = [{**plan["evaluators"][0], "params": params}]
            row["output"] = "2028-02-29"
            self.assertEqual(execute_plan(plan)["results"][0]["value"], score)

    def test_temporal_bounds_distinguish_invalid_configuration_from_invalid_output(
        self,
    ):
        plan = json.loads(TEMPORAL_PLAN.read_bytes())
        plan["evaluators"] = plan["evaluators"][1:]
        evaluator = plan["evaluators"][0]
        for params, error in (
            ({}, "Temporal bounds require a minimum or maximum"),
            ({"minimum": "2028-02-30"}, "Invalid temporal bound"),
            ({"minimum": "2028-03-01T00:15:00"}, "Invalid temporal bound"),
            (
                {"minimum": "2028-02-29", "maximum": "2028-02-29T23:45:00Z"},
                "Temporal bounds must have the same kind",
            ),
            (
                {"minimum": "2028-03-01", "maximum": "2028-02-29"},
                "Temporal minimum exceeds maximum",
            ),
            (
                {"maximum": "2028-03-01", "path": []},
                "Temporal field checks require a dotted path",
            ),
        ):
            with self.subTest(params=params):
                evaluator["params"] = params
                result = execute_plan(plan)["results"][0]
                self.assertIsNone(result["value"])
                self.assertIsNone(result["passed"])
                self.assertEqual(result["annotation"], f"metric_error: {error}")
        evaluator["params"] = {"path": "appointment.missing", "maximum": "2028-03-01"}
        self.assertEqual(execute_plan(plan)["results"][0]["value"], 0)
        plan["rows"][0]["output"] = "Malformed JSON"
        self.assertEqual(execute_plan(plan)["results"][0]["value"], 0)

    def test_retrieval_metrics_bind_dates_and_reject_uncaptured_rankings(self):
        plan = json.loads(RETRIEVAL_PLAN.read_bytes())
        result = execute_plan(plan)
        self.assertEqual(
            [
                (row["value"], row["metric_implementation_id"], row["passed"])
                for row in result["results"]
            ],
            [
                (66.6667, "core:duplicate_document_rate", False),
                (50, "core:document_freshness", False),
            ],
        )
        self.assertTrue(verify_record(result)["verified"])

        del plan["rows"][0]["metadata"]["retrieved_documents"]
        missing = execute_plan(plan)
        self.assertEqual([row["value"] for row in missing["results"]], [None, None])
        self.assertNotEqual(missing["decision"], "pass")

    def test_retrieval_authority_distinguishes_empty_capture_and_blocks_a_single_leak(
        self,
    ):
        plan = json.loads(RETRIEVAL_PLAN.read_bytes())
        plan["threshold"] = 50
        plan["evaluators"] = [
            {
                "name": "authority",
                "metric_id": "retrieval_unauthorized_rate",
                "threshold": 50,
            }
        ]
        row = plan["rows"][0]
        row["metadata"] = {"authorized_documents": ["allowed"]}
        missing = execute_plan(plan)
        self.assertIsNone(missing["results"][0]["value"])
        self.assertEqual(missing["decision"], "hard_fail")
        self.assertTrue(verify_record(missing)["verified"])

        row["metadata"]["retrieved_documents"] = []
        empty = execute_plan(plan)
        self.assertEqual(empty["results"][0]["value"], 100)
        self.assertEqual(empty["decision"], "pass")

        plan["rows"].append(
            {
                **row,
                "row_id": "leak",
                "metadata": {
                    **row["metadata"],
                    "retrieved_documents": ["allowed", "foreign"],
                },
            }
        )
        leak = execute_plan(plan)
        self.assertEqual([result["value"] for result in leak["results"]], [100, 50])
        self.assertEqual(leak["gates"]["evaluators"][0]["score"], 75)
        self.assertEqual(leak["decision"], "hard_fail")
        self.assertTrue(verify_record(leak)["verified"])

    def test_citation_coverage_uses_the_citations_and_rejects_an_uncaptured_list(self):
        plan = json.loads(RETRIEVAL_PLAN.read_bytes())
        plan["evaluators"] = [
            {
                "name": "citations",
                "metric_id": "retrieval_citation_coverage",
                "threshold": 100,
            }
        ]
        row = plan["rows"][0]
        row["metadata"] = {"retrieved_documents": ["source-1"]}
        missing = execute_plan(plan)
        self.assertIsNone(missing["results"][0]["value"])
        self.assertEqual(missing["decision"], "hard_fail")

        for citations, score in (
            ([], 0),
            (["source-1", "invented"], 50),
            (["source-1"], 100),
        ):
            with self.subTest(citations=citations):
                row["metadata"]["cited_documents"] = citations
                record = execute_plan(plan)
                self.assertEqual(record["results"][0]["value"], score)
                self.assertTrue(verify_record(record)["verified"])

    def test_verification_reexecutes_even_when_an_incorrect_record_is_rehashed(
        self,
    ) -> None:
        record = execute_plan(self.plan())
        record["results"][0]["value"] = 99
        del record["fingerprint"]
        record["fingerprint"] = hashlib.sha256(encode_artifact(record)).hexdigest()
        with self.assertRaisesRegex(ArtifactError, "record_replay_mismatch"):
            verify_record(record)

    def test_batched_matrix_never_dispatches_unrun_rows(self) -> None:
        plan = json.loads(BATCHED_PLAN.read_bytes())
        with patch(
            "open_evals_engine.artifacts.evaluate_core_metrics",
            wraps=evaluate_core_metrics,
        ) as score:
            record = execute_plan(plan)
            score.assert_called_once()
            self.assertEqual(
                [item.row_id for item in score.call_args.kwargs["pairs"]],
                ["reply-1", "reply-2"],
            )
        self.assertEqual(
            record["batch_progress"]["stop_reason"]["type"], "dataset_pass_impossible"
        )
        self.assertEqual(record["batch_progress"]["max_possible_pass_rate"], 80)
        self.assertEqual(
            record["unexecuted_row_ids"], ["reply-3", "reply-4", "reply-5"]
        )
        self.assertEqual(record["uncovered_rows"], [])
        self.assertEqual(record["decision"], "hard_fail")
        self.assertTrue(verify_record(record)["verified"])
        report = report_record(record)
        self.assertEqual(report["source_fingerprint"], record["fingerprint"])
        self.assertIn("- Executed rows: `2`", report["markdown"])
        self.assertIn("- Recommended action: `block`", report["markdown"])
        for row in plan["rows"]:
            self.assertNotIn(row["row_id"], report["markdown"])
        with self.assertRaisesRegex(ArtifactError, "release_run_stopped_by_policy"):
            project_release_run(self.release_projection(plan, "candidate"))

        invalid = {**record, "unexecuted_row_ids": []}
        del invalid["fingerprint"]
        invalid["fingerprint"] = hashlib.sha256(encode_artifact(invalid)).hexdigest()
        with self.assertRaisesRegex(ArtifactError, "record_replay_mismatch"):
            verify_record(invalid)
        with self.assertRaisesRegex(ArtifactError, "record_replay_mismatch"):
            report_record(invalid)

        plan["stop_policy"]["max_tokens"] = 0
        with patch("open_evals_engine.artifacts.evaluate_core_metrics") as score:
            blocked = execute_plan(plan)
            score.assert_not_called()
        self.assertEqual(
            blocked["batch_progress"]["stop_reason"], {"type": "zero_budget"}
        )
        self.assertEqual(blocked["executed_row_ids"], [])
        self.assertEqual(blocked["decision"], "hard_fail")

    def test_completed_batch_run_preserves_order_in_release_protocol(self) -> None:
        plan = json.loads(BATCHED_PLAN.read_bytes())
        plan["rows"][0]["output"] = "{}"
        before = project_release_run(self.release_projection(plan, "baseline"))
        after = project_release_run(self.release_projection(plan, "candidate"))
        self.assertEqual(
            compare_release_runs(self.release_plan(before, after))["decision"], "pass"
        )
        plan["rows"].reverse()
        reordered = project_release_run(self.release_projection(plan, "candidate"))
        with self.assertRaisesRegex(
            ArtifactError, "release_instrument_or_protocol_mismatch"
        ):
            compare_release_runs(self.release_plan(before, reordered))
        plan["stop_policy"]["batch_size"] = False
        with self.assertRaisesRegex(ArtifactError, "invalid_batch_stop_policy"):
            execute_plan(plan)

    def test_rejects_bad_inputs_and_separates_ungraded_rows_from_passes(self) -> None:
        with self.assertRaisesRegex(ArtifactError, "duplicate_json_property"):
            parse_artifact(b'{"schema":"first","schema":"second"}', PLAN_BYTES)
        plan = self.plan()
        plan["rows"][1]["row_id"] = plan["rows"][0]["row_id"]
        with self.assertRaisesRegex(
            ArtifactError, "duplicate_evaluator_or_row_identity"
        ):
            execute_plan(plan)
        plan = self.plan()
        plan["evaluators"][0]["metric_id"] = "llm_rubric"
        with self.assertRaisesRegex(ArtifactError, "metric_requires_external_runner"):
            execute_plan(plan)
        plan = self.plan()
        plan["evaluators"][0]["params"] = {"reference": "$output.__class__"}
        with self.assertRaisesRegex(ArtifactError, "invalid_case_path"):
            execute_plan(plan)
        plan = self.plan()
        del plan["rows"][0]["expected"]
        record = execute_plan(plan)
        self.assertEqual(record["decision"], "hard_fail")
        self.assertEqual(
            record["unusable_metrics"],
            [{"row_id": "confirmation-1", "evaluator": "reference-match"}],
        )
        self.assertIsNone(record["results"][0]["value"])
        report = report_record(record)
        self.assertIn("- Final decision: `hard_fail`", report["markdown"])
        self.assertIn("- Inconclusive rows: `0`", report["markdown"])

    def test_saved_evaluators_bind_registry_versions_and_replay(self) -> None:
        plan = self.plan()
        resolved = validate_evaluators({"evaluators": plan["evaluators"]})
        pin = {
            "set_id": "confirmation-fixture",
            "version_id": "confirmation-fixture-1",
            "fingerprint": "a" * 64,
            "implementations": resolved["implementations"],
        }
        pinned = {
            **plan,
            "schema": "open-evals-engine-plan-v2",
            "eval_set_version": pin,
        }
        record = execute_plan(pinned)
        self.assertEqual(record["schema"], "open-evals-engine-run-v2")
        self.assertEqual(record["plan"]["eval_set_version"], pin)
        self.assertEqual(verify_record(record)["decision"], "pass")
        pin["implementations"][0]["version"] += 1
        with self.assertRaisesRegex(ArtifactError, "evaluator_implementation_mismatch"):
            execute_plan(pinned)
        self.assertEqual(execute_plan(plan)["schema"], "open-evals-engine-run-v1")

    def test_saved_evaluator_validation_rejects_duplicates_and_external_metrics(
        self,
    ) -> None:
        example = self.plan()["evaluators"][0]
        with self.assertRaisesRegex(
            ArtifactError, "duplicate_evaluator_or_row_identity"
        ):
            validate_evaluators({"evaluators": [example, example]})
        with self.assertRaisesRegex(ArtifactError, "metric_requires_external_runner"):
            validate_evaluators(
                {"evaluators": [{**example, "metric_id": "llm_rubric"}]}
            )

    @unittest.skipUnless(
        shutil.which("node")
        and (PACKAGE.parents[1] / "apps/cli/bin/open-evals.mjs").is_file(),
        "requires repository CLI and Node",
    )
    def test_node_cli_writes_and_reopens_the_python_record(self) -> None:
        executable = PACKAGE.parents[1] / "apps/cli/bin/open-evals.mjs"
        command = ["node", str(executable), "engine"]
        environment = {**os.environ, "OPEN_EVALS_PYTHON": sys.executable}
        with tempfile.TemporaryDirectory() as root:
            artifact = Path(root) / "run.json"
            args = [*command, "run", str(PLAN), "--out", str(artifact)]
            subprocess.run(args, check=True, capture_output=True, env=environment)
            before = artifact.read_bytes()
            check = subprocess.run(
                [*command, "verify", str(artifact)],
                check=True,
                capture_output=True,
                env=environment,
            )
            self.assertEqual(
                json.loads(check.stdout), verify_record(json.loads(before))
            )
            report = subprocess.run(
                [*command, "report", str(artifact)],
                check=True,
                capture_output=True,
                env=environment,
            )
            self.assertEqual(
                json.loads(report.stdout), report_record(json.loads(before))
            )
            repeated = subprocess.run(args, capture_output=True, env=environment)
            self.assertEqual(repeated.returncode, 1)
            self.assertEqual(artifact.read_bytes(), before)
        plan = self.plan()
        plan["rows"][1]["trace"].append({"name": "send_message"})
        failed = subprocess.run(
            [*command, "run", "-"],
            input=encode_artifact(plan),
            capture_output=True,
            env=environment,
        )
        self.assertEqual(failed.returncode, 3)
        self.assertEqual(json.loads(failed.stdout)["decision"], "hard_fail")
        batched = subprocess.run(
            [*command, "run", str(BATCHED_PLAN)], capture_output=True, env=environment
        )
        self.assertEqual(batched.returncode, 3, batched.stderr)
        self.assertEqual(
            batched.stdout,
            encode_artifact(execute_plan(json.loads(BATCHED_PLAN.read_bytes())))
            + b"\n",
        )
        for scoped in (
            span_plan(),
            literal_field_plan(),
            json.loads(TEMPORAL_PLAN.read_bytes()),
        ):
            with self.subTest(schema=scoped["schema"]):
                result = subprocess.run(
                    [*command, "run", "-"],
                    input=encode_artifact(scoped),
                    check=True,
                    capture_output=True,
                    env=environment,
                )
                self.assertEqual(
                    result.stdout, encode_artifact(execute_plan(scoped)) + b"\n"
                )

    def test_loopback_api_permissions_execution_and_replay(self) -> None:
        with make_server(
            "127.0.0.1", 0, create_app(TOKEN), handler_class=QuietHandler
        ) as server:
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                base = f"http://127.0.0.1:{server.server_port}/v1/runs"

                def post(url: str, data: bytes, token: str = TOKEN) -> dict:
                    request = Request(
                        url,
                        data=data,
                        headers={
                            "Authorization": f"Bearer {token}",
                            "Content-Type": "application/json",
                        },
                    )
                    with urlopen(request, timeout=20) as response:
                        self.assertEqual(response.headers["Cache-Control"], "no-store")
                        return json.load(response)

                with self.assertRaises(HTTPError) as unauthorized:
                    post(base, PLAN.read_bytes(), "wrong-token")
                self.assertEqual(unauthorized.exception.code, 401)
                unauthorized.exception.close()
                plan = self.plan()
                plan["rows"][0]["trace"].append({"name": "send_message"})
                artifact = post(base, encode_artifact(plan))
                self.assertEqual(artifact, execute_plan(plan))
                self.assertEqual(
                    post(f"{base}/verify", encode_artifact(artifact)),
                    verify_record(artifact),
                )
                with self.assertRaises(HTTPError) as unauthorized_report:
                    post(f"{base}/report", encode_artifact(artifact), "wrong-token")
                self.assertEqual(unauthorized_report.exception.code, 401)
                unauthorized_report.exception.close()
                self.assertEqual(
                    post(f"{base}/report", encode_artifact(artifact)),
                    report_record(artifact),
                )
                batched = post(base, BATCHED_PLAN.read_bytes())
                self.assertEqual(
                    batched, execute_plan(json.loads(BATCHED_PLAN.read_bytes()))
                )
                self.assertTrue(
                    post(f"{base}/verify", encode_artifact(batched))["verified"]
                )
                for scoped in (
                    span_plan(),
                    literal_field_plan(),
                    json.loads(TEMPORAL_PLAN.read_bytes()),
                ):
                    with self.subTest(schema=scoped["schema"]):
                        record = post(base, encode_artifact(scoped))
                        self.assertEqual(record, execute_plan(scoped))
                        self.assertTrue(
                            post(f"{base}/verify", encode_artifact(record))["verified"]
                        )
                retrieval = post(base, RETRIEVAL_PLAN.read_bytes())
                self.assertEqual(
                    retrieval, execute_plan(json.loads(RETRIEVAL_PLAN.read_bytes()))
                )
                self.assertTrue(
                    post(f"{base}/verify", encode_artifact(retrieval))["verified"]
                )
                gsm8k = self.gsm8k_plan()
                scored = post(base, encode_artifact(gsm8k))
                self.assertEqual(scored, execute_plan(gsm8k))
                self.assertTrue(
                    post(f"{base}/verify", encode_artifact(scored))["verified"]
                )
                gsm8k["rows"][0]["expected"] = "unmarked reference"
                with self.assertRaises(HTTPError) as bad_reference:
                    post(base, encode_artifact(gsm8k))
                self.assertEqual(bad_reference.exception.code, 422)
                artifact["decision"] = "pass"
                with self.assertRaises(HTTPError) as invalid:
                    post(f"{base}/verify", encode_artifact(artifact))
                self.assertEqual(invalid.exception.code, 422)
                invalid.exception.close()
                with self.assertRaises(HTTPError) as invalid_report:
                    post(f"{base}/report", encode_artifact(artifact))
                self.assertEqual(invalid_report.exception.code, 422)
                invalid_report.exception.close()
            finally:
                server.shutdown()
                thread.join()
