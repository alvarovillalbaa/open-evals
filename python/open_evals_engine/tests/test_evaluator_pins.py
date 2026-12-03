import unittest
from datetime import date
from hashlib import sha256

from open_evals_engine.contracts import EvalSetContract, MetricSpec
from open_evals_engine.evaluators import UnsupportedMetricError
from open_evals_engine.evaluators.pins import (
    UnknownRunEvaluator,
    evaluation_snapshot_sha256,
    project_evaluator_pins,
)


class EvaluatorPinsTests(unittest.TestCase):
    def test_selected_order_and_provider_precedence_are_part_of_the_pin(self):
        contract = EvalSetContract(
            name="support",
            target_slug="support",
            evaluators=(
                MetricSpec("exact", "text_equals"),
                MetricSpec(
                    "judge",
                    "llm_rubric",
                    rubric_path="policy.md",
                    provider_profile="judge.override",
                ),
                MetricSpec("similar", "embedding_cosine_similarity"),
            ),
            metadata={
                "providers": {"judge": "judge.suite", "embedding": "embedding.suite"}
            },
        )
        calls = []

        def resolver(profile, role):
            calls.append((profile, role))
            return f"{role}/{profile}"

        names = ["similar", "exact", "judge"]
        report = project_evaluator_pins(
            contract, names, grader_version=4, provider_fingerprint=resolver
        )
        self.assertEqual(
            calls, [("embedding.suite", "embedding"), ("judge.override", "judge")]
        )
        self.assertEqual([row["evaluator_name"] for row in report["evaluators"]], names)
        embedding, exact, judge = report["evaluators"]
        self.assertTrue(embedding["can_influence_gate"])
        self.assertTrue(exact["can_influence_gate"])
        self.assertIsNone(embedding["judge_fingerprint"])
        self.assertFalse(judge["can_influence_gate"])
        self.assertEqual(judge["judge_fingerprint"], judge["evaluator_fingerprint"])
        resolved = project_evaluator_pins(
            contract,
            names,
            grader_version=4,
            provider_fingerprint=lambda *_: "new-provider",
        )["evaluators"]
        self.assertNotEqual(
            resolved[0]["evaluator_fingerprint"], embedding["evaluator_fingerprint"]
        )
        self.assertEqual(resolved[1], exact)
        self.assertNotEqual(
            resolved[2]["judge_fingerprint"], judge["judge_fingerprint"]
        )

    def test_default_resolution_validation_and_empty_selection(self):
        def resolver(profile, role):
            self.assertIsNone(profile)
            self.assertEqual(role, "judge")
            return "default-judge"

        suite = EvalSetContract(
            "test", "test", evaluators=(MetricSpec("judge", "llm_rubric"),)
        )
        first = project_evaluator_pins(
            suite, ["judge"], grader_version=1, provider_fingerprint=resolver
        )
        second = project_evaluator_pins(
            suite, ["judge"], grader_version=2, provider_fingerprint=resolver
        )
        self.assertNotEqual(first, second)
        self.assertEqual(
            project_evaluator_pins(
                None, [], grader_version=1, provider_fingerprint=resolver
            ),
            {"evaluators": []},
        )
        with self.assertRaisesRegex(
            UnknownRunEvaluator, "Evaluator is not registered: absent"
        ):
            project_evaluator_pins(
                suite, ["absent"], grader_version=1, provider_fingerprint=resolver
            )
        wrong = EvalSetContract(
            "test", "test", evaluators=(MetricSpec("judge", "invented_metric"),)
        )
        with self.assertRaises(UnsupportedMetricError):
            project_evaluator_pins(
                wrong, ["judge"], grader_version=1, provider_fingerprint=resolver
            )

    def test_snapshot_checksum_preserves_legacy_bytes(self):
        value = {"limit": 1.0, "name": "rúbrica", "date": date(2026, 12, 3)}
        expected = '{"date":"2026-12-03","limit":1.0,"name":"rúbrica"}'.encode()
        self.assertEqual(
            evaluation_snapshot_sha256(value), sha256(expected).hexdigest()
        )
        self.assertNotEqual(
            evaluation_snapshot_sha256(value),
            evaluation_snapshot_sha256({**value, "limit": 1}),
        )
        with self.assertRaises(ValueError):
            evaluation_snapshot_sha256({"limit": float("nan")})


if __name__ == "__main__":
    unittest.main()
