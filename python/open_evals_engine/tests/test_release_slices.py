"""Verify cohort gates from policy compilation to the terminal release queue."""

import json
import os
import subprocess
import sys
from copy import deepcopy
from unittest import TestCase

from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.comparison.release import (
    SLICED_SOURCE_RECORD_SCHEMA,
    compare_release_sources,
    prepare_projected_release_sources,
    verify_release_sources,
)
from open_evals_engine.comparison.release_alert_outbox import (
    read_projected_release_report,
)
from open_evals_engine.comparison.release_evidence import prepare_release_evidence
from open_evals_engine.comparison.release_slices import compile_release_slices
from test_release_evidence import CLI, fixture
from test_release_sources import (
    calibrated_request,
    digest,
    native_request,
    verify_request,
)

TARGET = "confirmations"


def release_fixture():
    original = compare_release_sources(native_request(critical_regression=False))[
        "comparison"
    ]["plan"]
    comparison = deepcopy(original)
    spanish = comparison["candidate"]["rows"][0]["row_id"]
    comparison["candidate"]["rows"][0].update(score=20, passed=False, critical=False)
    comparison["baseline"]["rows"][0]["critical"] = False
    comparison["candidate"]["score"] = 98
    comparison["absolute_threshold"] = 90
    catalog = {
        "row_attributes": {
            row["row_id"]: {
                "input": {"locale": "es-ES" if row["row_id"] == spanish else "en"},
                "thread": {"turn_count": 24 if row["row_id"] == spanish else 3},
            }
            for row in comparison["candidate"]["rows"]
        },
        "definitions": [
            {
                "id": "spanish",
                "where": [
                    {"field": "input.locale", "operator": "equals", "value": "es-ES"}
                ],
                "gates": {"pass_rate_min": 0.9},
            },
            {
                "id": "long-threads",
                "where": [
                    {"field": "thread.turn_count", "operator": "gte", "value": 20}
                ],
                "gates": {"p10_score_min": 0.75},
            },
        ],
    }
    return {"comparison_plan": comparison, "slices": catalog}


def comparison_request(prepared):
    return {key: prepared[key] for key in ("plan", "sources")}


def compiled_members(labels, field, operator, value):
    catalog = {
        "row_attributes": labels,
        "definitions": [
            {
                "id": "cohort",
                "where": [{"field": field, "operator": operator, "value": value}],
                "gates": {"minimum_rows": 1},
            }
        ],
    }
    (cohort,) = compile_release_slices(catalog, list(labels))["slices"]
    return cohort["row_ids"]


class ReleaseSliceTests(TestCase):
    def test_scalar_and_collection_membership_preserve_json_boolean_types(self):
        labels = {
            "bool": {"value": True, "items": [True]},
            "number": {"value": 1, "items": [1]},
            "float": {"value": 1.0, "items": [1.0]},
            "string": {"value": "1", "items": ["1"]},
            "missing": {},
        }
        cases = (
            ("value", "equals", True, ["bool"]),
            ("value", "equals", 1, ["float", "number"]),
            ("value", "not_equals", True, ["float", "number", "string"]),
            ("value", "in", [True, "1"], ["bool", "string"]),
            ("value", "not_in", [1], ["bool", "string"]),
            ("value", "contains", "1", ["string"]),
            ("items", "contains", True, ["bool"]),
            ("items", "intersects", [1], ["float", "number"]),
            ("items", "intersects", [True, "1"], ["bool", "string"]),
        )
        for field, operator, value, expected in cases:
            with self.subTest(operator=operator, value=value):
                self.assertEqual(
                    compiled_members(labels, field, operator, value), expected
                )

    def test_numeric_conditions_do_not_coerce_flags_or_numeric_strings(self):
        cases = (("gte", True), ("lte", True), ("gt", False), ("lt", False))
        for operator, expected in cases:
            with self.subTest(operator=operator):
                self.assertEqual(
                    compiled_members({"row": {"turns": 1.0}}, "turns", operator, 1),
                    ["row"] if expected else [],
                )
                for value in (True, "1"):
                    with self.subTest(value=value):
                        with self.assertRaisesRegex(
                            ArtifactError, "invalid_release_slice_attributes"
                        ):
                            compiled_members(
                                {"row": {"turns": value}}, "turns", operator, 1
                            )

    def test_boolean_slice_can_block_a_passing_release_aggregate(self):
        draft = release_fixture()
        rows = draft["comparison_plan"]["candidate"]["rows"]
        failed, passing = rows
        self.assertFalse(failed["passed"])
        self.assertTrue(passing["passed"])
        draft["slices"] = {
            "row_attributes": {
                failed["row_id"]: {"flag": False},
                passing["row_id"]: {"flag": 0},
            },
            "definitions": [
                {
                    "id": "exact-flag",
                    "where": [{"field": "flag", "operator": "equals", "value": False}],
                    "gates": {"pass_rate_min": 0.5},
                }
            ],
        }
        request = comparison_request(prepare_projected_release_sources(draft))
        record = compare_release_sources(request)
        self.assertEqual(record["comparison"]["decision"], "pass")
        self.assertEqual(record["decision"], "fail")
        (cohort,) = record["plan"]["slices"]["slices"]
        self.assertEqual(cohort["row_ids"], [failed["row_id"]])
        after = record["slices"]["results"]["exact-flag"]["candidate"]
        self.assertEqual(
            (after["row_count"], after["passed_rows"], after["pass_rate"]), (1, 0, 0)
        )
        self.assertTrue(
            verify_release_sources(verify_request(request, record))["verified"]
        )

    def test_failing_cohorts_block_an_aggregate_pass_and_replay_exactly(self):
        draft = release_fixture()
        prepared = prepare_projected_release_sources(draft)
        request = comparison_request(prepared)
        record = compare_release_sources(request)
        self.assertEqual(record["schema"], SLICED_SOURCE_RECORD_SCHEMA)
        self.assertEqual(record["comparison"]["decision"], "pass")
        self.assertEqual(record["decision"], "fail")
        self.assertEqual(record["slices"]["failed"], ["long-threads", "spanish"])
        slices = record["slices"]["results"]
        self.assertEqual(slices["long-threads"]["candidate"]["p10_score"], 0.2)
        self.assertEqual(slices["spanish"]["candidate"]["pass_rate"], 0)
        self.assertEqual(slices["spanish"]["baseline"]["pass_rate"], 1)
        self.assertNotIn(b"es-ES", encode_artifact(record))
        verification = verify_request(request, record)
        self.assertTrue(verify_release_sources(verification)["verified"])
        edited = deepcopy(verification)
        edited["record"]["plan"]["slices"]["slices"][0]["row_ids"] = []
        with self.assertRaisesRegex(ArtifactError, "plan_pin_mismatch"):
            verify_release_sources(edited)
        edited = deepcopy(verification)
        edited["record"]["slices"]["failed"] = []
        with self.assertRaisesRegex(ArtifactError, "comparison_replay_mismatch"):
            verify_release_sources(edited)

    def test_empty_cohort_fails_and_missing_or_invalid_labels_cannot_seal(self):
        draft = release_fixture()
        conditions = draft["slices"]["definitions"][0]["where"]
        conditions[0]["value"] = "fr"
        request = comparison_request(prepare_projected_release_sources(draft))
        report = compare_release_sources(request)["slices"]["results"]["spanish"][
            "candidate"
        ]
        self.assertFalse(report["gate_passed"])
        self.assertEqual(report["row_count"], 0)
        self.assertIsNone(report["p10_score"])
        altered = deepcopy(draft)
        altered["slices"]["row_attributes"].pop(
            next(iter(altered["slices"]["row_attributes"]))
        )
        with self.assertRaisesRegex(ArtifactError, "attributes_do_not_match_manifest"):
            prepare_projected_release_sources(altered)
        draft["slices"]["definitions"][0]["gates"] = {"minimum_rows": 0}
        with self.assertRaisesRegex(ArtifactError, "invalid_release_slice_count"):
            prepare_projected_release_sources(draft)
        request["plan"]["slices"]["slices"][0]["row_ids"] = ["another-case"]
        with self.assertRaisesRegex(ArtifactError, "rows_do_not_match_manifest"):
            compare_release_sources(request)

    def test_slice_and_calibration_evidence_are_required_independently(self):
        comparison = calibrated_request()
        draft = release_fixture()
        row = draft["comparison_plan"]["candidate"]["rows"][0]
        row.update(score=100, passed=True)
        draft["calibration_plan_fingerprint"] = comparison["plan"][
            "calibration_plan_fingerprint"
        ]
        request = comparison_request(prepare_projected_release_sources(draft))
        request["sources"]["calibration"] = comparison["sources"]["calibration"]
        record = compare_release_sources(request)
        self.assertEqual(record["decision"], "pass")
        self.assertEqual(record["slices"]["decision"], "pass")
        self.assertEqual(record["calibration"]["decision"], "pass")
        self.assertTrue(
            verify_release_sources(verify_request(request, record))["verified"]
        )
        request["sources"]["calibration"] = None
        self.assertEqual(compare_release_sources(request)["decision"], "fail")

    def test_tool_cohort_preserves_criticality_across_both_arms(self):
        draft = release_fixture()
        baseline = draft["comparison_plan"]["baseline"]["rows"][0]
        baseline.update(score=20, passed=False, critical=True)
        draft["slices"]["row_attributes"][baseline["row_id"]]["trace"] = {
            "tools": ["email.send"]
        }
        draft["slices"]["definitions"] = [
            {
                "id": "high-risk-tools",
                "where": [
                    {
                        "field": "trace.tools",
                        "operator": "intersects",
                        "value": ["email.send"],
                    }
                ],
                "gates": {"critical_failures_max": 0},
            }
        ]
        request = comparison_request(prepare_projected_release_sources(draft))
        record = compare_release_sources(request)
        self.assertEqual(record["comparison"]["decision"], "pass")
        self.assertEqual(record["comparison"]["report"]["critical_regressions"], 0)
        self.assertEqual(record["decision"], "fail")
        report = record["slices"]["results"]["high-risk-tools"]["candidate"]
        self.assertEqual(report["critical_failures"], 1)
        self.assertFalse(report["gate_passed"])

    def run_release_slice_cli(self):
        def cli(action, value, status=0):
            result = subprocess.run(
                [str(CLI), "engine", action, "-"],
                input=encode_artifact(value),
                capture_output=True,
                timeout=15,
                env={
                    **os.environ,
                    "OPEN_EVALS_PYTHON": sys.executable,
                    "PYTHONDONTWRITEBYTECODE": "1",
                },
            )
            self.assertEqual(result.returncode, status, result.stderr)
            return json.loads(result.stdout)

        draft = release_fixture()
        prepared = cli("release-projected-plan", draft)
        request = comparison_request(prepared)
        record = cli("release-source-compare", request, status=3)
        self.assertEqual(record["comparison"]["decision"], "pass")
        self.assertEqual(record["decision"], "fail")
        self.assertIn("spanish", record["slices"]["failed"])
        spanish = record["slices"]["results"]["spanish"]
        self.assertEqual(spanish["baseline"]["pass_rate"], 1)
        self.assertEqual(spanish["candidate"]["pass_rate"], 0)
        source = verify_request(request, record)
        self.assertTrue(cli("release-source-verify", source)["verified"])
        return draft, prepared, request, record, source

    def test_direct_cli_replays_a_failed_slice_after_the_aggregate_passes(self):
        self.run_release_slice_cli()

    def test_cli_and_worker_commit_an_aggregate_alert_with_private_report_binding(self):
        from test_release_terminal_api import TerminalReleaseWorkerTests

        draft, prepared, request, record, source = self.run_release_slice_cli()
        worker = TerminalReleaseWorkerTests()
        worker.setUp()
        self.addCleanup(worker.doCleanups)
        approved, evidence = fixture()
        approved["comparison_plans"][TARGET] = prepared["plan_fingerprint"]
        evidence.update(prepare_release_evidence(approved))
        evidence["comparisons"][TARGET] = source
        with worker.worker() as call:
            self.assertEqual(
                call("release/sources/projected-plan", draft), (200, prepared)
            )
            self.assertEqual(call("release/sources/compare", request), (200, record))
            status, archive = call(
                "release/terminal/seal", {**worker.request, "evidence": evidence}
            )
            self.assertEqual(status, 200, archive)
            status, committed = call(
                "release/terminal/commit",
                {
                    "archive": archive,
                    "expected_fingerprint": archive["fingerprint"],
                },
            )
            self.assertEqual(status, 200, committed)
        receipt = committed["entry"]["receipt"]
        (signal,) = receipt["signals"]
        self.assertEqual(signal["trigger"], "comparison_failed")
        self.assertNotIn(b"spanish", encode_artifact(receipt))
        binding = read_projected_release_report(
            root=worker.outbox,
            policy_fingerprint=digest(worker.policy),
            target_ref=signal["target_ref"],
            **receipt["report_ref"],
        )
        self.assertEqual(
            binding,
            {
                key: request["sources"]["candidate"][key]
                for key in ("run_id", "result_checksum")
            },
        )
