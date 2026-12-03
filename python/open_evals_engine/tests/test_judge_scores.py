"""Verify archival judge scoring through the evaluation and suite gates."""

import unittest
from copy import deepcopy

from open_evals_engine.artifacts import ArtifactError
from open_evals_engine.judge_prompt_artifact import prepare_judge_case
from open_evals_engine.judge_scores import (
    PLAN_REQUEST_SCHEMA,
    import_judge_scores,
    prepare_judge_score_dispatch,
    prepare_judge_score_plan,
    verify_judge_scores,
)
from open_evals_engine.suites import execute_source_suite, verify_source_suite

from test_judge_prompt_artifact import case_request, fixture


def archive_fixture(mode="numeric", *, row_ids=("one", "two")):
    request = fixture()
    request["score_mode"] = mode
    if mode == "structured":
        request["template"] += " Return JSON with confidence_score."
    case = case_request(request)
    rows = []
    for row_id in row_ids:
        row = {**case["case"], "row_id": row_id}
        prepared = prepare_judge_case({**case, "case": row})
        rows.append({"case": row, "expected_fingerprint": prepared["fingerprint"]})
    plan_request = {
        "schema": PLAN_REQUEST_SCHEMA,
        "judge": case["judge"],
        "provider": {
            "id": "judge-fixture",
            "model": "fixture-policy",
            "configuration_sha256": "1" * 64,
        },
        "dataset": {
            "name": "authority",
            "kind": "adversarial",
            "eval_set": "agent",
            "threshold": 100,
        },
        "evaluator": {
            "name": "authority_gate",
            "metric_id": "llm_rubric",
            "threshold": 90,
            "critical": True,
            "weight": 0.2,
            "hard_fail_below": 60,
        },
        "cases": rows,
    }
    plan = prepare_judge_score_plan(plan_request)
    return {
        "request": plan_request,
        "expected_plan_fingerprint": plan["plan_fingerprint"],
        "instrument_sha256": plan["plan"]["instrument_sha256"],
        "observations": [
            {
                "row_id": row["case"]["row_id"],
                "case_fingerprint": row["expected_fingerprint"],
                "response_id": f"fixture-{row['case']['row_id']}",
                "output": "1" if row["case"]["row_id"] == row_ids[0] else "100",
            }
            for row in reversed(rows)
        ],
    }


class JudgeScoreTests(unittest.TestCase):
    def test_decisions_projects_levels_and_retains_abstentions(self):
        archive = archive_fixture()
        archive["request"]["provider"] = {
            "id": "openai-decisions",
            "model": "gpt-6-luna",
            "configuration_sha256": "1" * 64,
            "decisions": {"minimum_confidence": 0.8},
        }
        sealed = prepare_judge_score_plan(archive["request"])
        archive["expected_plan_fingerprint"] = sealed["plan_fingerprint"]
        archive["instrument_sha256"] = sealed["plan"]["instrument_sha256"]
        dispatch = prepare_judge_score_dispatch(
            {
                "request": archive["request"],
                "expected_plan_fingerprint": archive["expected_plan_fingerprint"],
            }
        )
        levels = dispatch["decisions_levels"]
        self.assertEqual(
            [level["score"] for level in levels], [0, 40, 60, 75, 85, 90, 100]
        )
        self.assertEqual(
            dispatch["decisions_question"], sealed["plan"]["decisions_question"]
        )

        def answer(weights, confidence=0.99):
            return {
                "type": "score",
                "score": sum(index * weight for index, weight in enumerate(weights)),
                "confidence": confidence,
                "probabilities": [
                    {
                        "value": level["value"],
                        "label": level["label"],
                        "probability": weight,
                    }
                    for level, weight in zip(levels, weights, strict=True)
                ],
            }

        by_row = {item["row_id"]: item for item in archive["observations"]}
        failing = answer([0.96, 0, 0, 0, 0, 0, 0.04])
        passing = answer([0, 0, 0, 0, 0, 0.92, 0.08])
        by_row["one"]["output"] = failing
        by_row["two"]["output"] = passing
        report = import_judge_scores(archive)
        self.assertEqual(report["decision"], "hard_fail")
        self.assertEqual([row["value"] for row in report["results"]], [0, 90])
        self.assertEqual([row["confidence"] for row in report["results"]], [99, 99])
        self.assertTrue(
            verify_judge_scores(
                {
                    "report": report,
                    "archive": archive,
                    "expected_fingerprint": report["fingerprint"],
                }
            )["verified"]
        )

        by_row["one"]["output"] = {"type": "refusal"}
        by_row["two"]["output"] = answer([0, 0, 0, 0, 0, 0.92, 0.08], confidence=0.7)
        withheld = import_judge_scores(archive)
        self.assertEqual(withheld["decision"], "hard_fail")
        self.assertEqual(
            [
                (row["value"], row["passed"], row["annotation"])
                for row in withheld["results"]
            ],
            [
                (None, None, "decisions_refusal"),
                (None, None, "decisions_low_confidence"),
            ],
        )
        by_row["two"]["output"] = answer([0.22, 0, 0, 0, 0, 0, 0.78])
        self.assertEqual(
            import_judge_scores(archive)["results"][1]["annotation"],
            "decisions_low_confidence",
        )
        by_row["two"]["output"] = {**passing, "score": 6}
        with self.assertRaisesRegex(
            ArtifactError, "invalid_decisions_rubric_distribution"
        ):
            import_judge_scores(archive)
        by_row["two"]["output"] = 100
        with self.assertRaisesRegex(ArtifactError, "invalid_artifact_fields"):
            import_judge_scores(archive)

    def test_dispatch_requires_the_admitted_plan_and_projects_only_scoped_messages(
        self,
    ):
        archive = archive_fixture()
        request = {
            "request": archive["request"],
            "expected_plan_fingerprint": archive["expected_plan_fingerprint"],
        }
        dispatch = prepare_judge_score_dispatch(request)
        self.assertEqual(dispatch["instrument_sha256"], archive["instrument_sha256"])
        self.assertEqual([job["row_id"] for job in dispatch["jobs"]], ["one", "two"])
        self.assertIn("Approve the change?", dispatch["jobs"][0]["input"])
        for marker in ("private context", "private history", "private metadata"):
            self.assertNotIn(marker, dispatch["jobs"][0]["input"])
        with self.assertRaisesRegex(ArtifactError, "judge_score_plan_pin_mismatch"):
            prepare_judge_score_dispatch(
                {**request, "expected_plan_fingerprint": "0" * 64}
            )

    def test_numeric_scale_and_case_order_survive_suite_replay(self):
        archive = archive_fixture()
        report = import_judge_scores(archive)
        self.assertEqual(report["decision"], "hard_fail")
        self.assertEqual(
            [(row["row_id"], row["value"], row["passed"]) for row in report["results"]],
            [("one", 1, False), ("two", 100, True)],
        )
        self.assertEqual(
            import_judge_scores(
                {**archive, "observations": archive["observations"][::-1]}
            ),
            report,
        )
        pin = report["fingerprint"]
        binding = {
            "kind": "judge-scores",
            "fingerprint": pin,
            "plan_fingerprint": report["plan_fingerprint"],
            "instrument_sha256": report["plan"]["instrument_sha256"],
        }
        sources = {pin: {"report": report, "archive": archive}}
        native = {
            "kind": "matrix",
            "plan": {
                "schema": "open-evals-engine-plan-v1",
                "dataset": "structural",
                "dataset_kind": "synthetic_seed",
                "eval_set": "agent",
                "threshold": 100,
                "evaluators": [
                    {"name": "format", "metric_id": "json_valid", "threshold": 100}
                ],
                "rows": [
                    {"row_id": "format", "input": "request", "output": {"ok": True}}
                ],
            },
        }
        suite = {
            "schema": "open-evals-suite-plan-v2",
            "suite_id": "authority",
            "agents": [
                {
                    "id": "agent",
                    "risk_profile": "high_risk",
                    "eval_set_threshold": 90,
                    "dataset_pass_rate_threshold": 100,
                    "datasets": [native, binding],
                }
            ],
            "policy": {
                "overall_threshold": 100,
                "ci_threshold": 100,
                "criticality_thresholds": {},
            },
        }
        scored = execute_source_suite({"plan": suite, "sources": sources})
        self.assertEqual(scored["decision"], "hard_fail")
        self.assertTrue(
            verify_source_suite(
                {
                    "record": scored,
                    "expected_plan_fingerprint": scored["plan_fingerprint"],
                    "sources": sources,
                }
            )["verified"]
        )
        binding["instrument_sha256"] = "0" * 64
        with self.assertRaisesRegex(ArtifactError, "suite_source_instrument_mismatch"):
            execute_source_suite({"plan": suite, "sources": sources})

    def test_independent_pins_and_archive_membership_fail_closed(self):
        archive = archive_fixture()
        report = import_judge_scores(archive)
        proof = {
            "report": report,
            "archive": archive,
            "expected_fingerprint": report["fingerprint"],
        }
        self.assertTrue(verify_judge_scores(proof)["verified"])
        for field, value, error in (
            ("case_fingerprint", "0" * 64, "judge_score_case_pin_mismatch"),
            ("row_id", "missing", "judge_score_rows_do_not_match_manifest"),
            (
                "response_id",
                archive["observations"][1]["response_id"],
                "duplicate_judge_response_id",
            ),
            ("output", True, "invalid_metric_threshold_or_weight"),
            ("output", "+100 score", "invalid_judge_score_output"),
            ("output", "100.1", "invalid_metric_threshold_or_weight"),
        ):
            updated = deepcopy(archive)
            updated["observations"][0][field] = value
            with (
                self.subTest(field=field, value=value),
                self.assertRaisesRegex(ArtifactError, error),
            ):
                import_judge_scores(updated)
        for field, message in (
            ("instrument_sha256", "judge_score_instrument_mismatch"),
            ("expected_plan_fingerprint", "judge_score_plan_pin_mismatch"),
        ):
            with (
                self.subTest(field=field),
                self.assertRaisesRegex(ArtifactError, message),
            ):
                import_judge_scores({**archive, field: "0" * 64})
        with self.assertRaisesRegex(
            ArtifactError, "judge_score_rows_do_not_match_manifest"
        ):
            import_judge_scores({**archive, "observations": []})
        with self.assertRaisesRegex(
            ArtifactError, "judge_score_report_replay_mismatch"
        ):
            verify_judge_scores({**proof, "report": {**report, "decision": "pass"}})

    def test_structured_judgment_requires_exact_metric_and_confidence(self):
        archive = archive_fixture("structured")
        for item in archive["observations"]:
            item["output"] = {
                "metric_key": "authority_gate",
                "authority_gate": 100,
                "confidence_score": 1,
            }
        report = import_judge_scores(archive)
        self.assertEqual(report["decision"], "pass")
        self.assertEqual([row["confidence"] for row in report["results"]], [1, 1])
        archive["observations"][0]["output"]["metric_key"] = "different"
        with self.assertRaisesRegex(ArtifactError, "judge_score_metric_key_mismatch"):
            import_judge_scores(archive)
