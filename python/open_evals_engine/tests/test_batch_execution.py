import unittest
from dataclasses import replace
from unittest.mock import Mock

from open_evals_engine.batch_execution import BatchExecutionError, execute_row_batches
from open_evals_engine.batching import EvalStopPolicy
from open_evals_engine.contracts import (
    EvalCase,
    EvalDatasetContract,
    EvalSetContract,
    MetricSpec,
)
from open_evals_engine.result_normalization import ResultNormalizationError


def materialize(pairs):
    return [
        replace(
            pair,
            output="{}",
            metadata={
                **pair.metadata,
                "eval_target_usage": {"available": True, "cost_usd": 0.01, "tokens": 3},
            },
        )
        for pair in pairs
    ]


def grade(pairs, _index):
    return {
        "status": "completed",
        "run_id": "fixture-provider",
        "output_items": [
            {
                "row_id": pair.row_id,
                "response": "redacted view",
                "results": [{"name": "rubric", "value": 95, "passed": True}],
            }
            for pair in reversed(pairs)
        ],
        "usage": {"available": True, "cost_usd": 0.02, "tokens": 4},
    }


class PortableRowBatchTests(unittest.TestCase):
    def setUp(self):
        self.pairs = [
            EvalCase(input="input", metadata={"row_id": str(index)})
            for index in range(4)
        ]
        self.eval_set = EvalSetContract(
            name="mixed",
            target_slug="fixture",
            evaluators=(
                MetricSpec(name="rubric", metric_id="llm_rubric"),
                MetricSpec(name="structure", metric_id="json_valid"),
            ),
        )

    def execute(self, **overrides):
        return execute_row_batches(
            **{
                "pairs": self.pairs,
                "eval_set": self.eval_set,
                "dataset": EvalDatasetContract(name="fixture"),
                "policy": EvalStopPolicy(batch_size=2),
                "threshold": 80.0,
                "materialize": materialize,
                "grade": grade,
                "should_cancel": lambda: False,
                **overrides,
            }
        )

    def test_blends_local_and_provider_results_and_stops_on_combined_usage(self):
        targets = Mock(side_effect=materialize)
        grader = Mock(side_effect=grade)
        reader = Mock(return_value={"sha256": "a" * 64})
        provider, results, rows, progress = self.execute(
            policy=EvalStopPolicy(batch_size=2, max_tokens=10),
            materialize=targets,
            grade=grader,
            judge_receipt=reader,
        )
        targets.assert_called_once()
        grader.assert_called_once()
        self.assertEqual(grader.call_args.args[1], 0)
        self.assertEqual([row["row_id"] for row in rows], ["0", "1"])
        self.assertEqual([row["output"] for row in rows], ["{}", "{}"])
        self.assertEqual(
            [item["name"] for item in rows[0]["assertions"]], ["rubric", "structure"]
        )
        self.assertEqual(rows[0]["assertions"][0]["judge_prompt"], {"sha256": "a" * 64})
        self.assertEqual(reader.call_count, 2)
        self.assertEqual(len(results), 4)
        self.assertEqual(progress.passed_rows, 2)
        self.assertEqual(progress.stop_reason["type"], "token_limit_exceeded")
        self.assertEqual(
            provider["usage"], {"available": True, "cost_usd": 0.04, "tokens": 10}
        )

    def test_target_or_grader_cancellation_retains_only_the_completed_prefix(self):
        cases = (
            (Mock(side_effect=[materialize(self.pairs[:2]), None]), grade, 1),
            (
                materialize,
                Mock(side_effect=[grade(self.pairs[:2], 0), {"status": "canceled"}]),
                2,
            ),
        )
        for target, grader, receipts in cases:
            with self.subTest(receipts=receipts):
                provider, results, rows, progress = self.execute(
                    materialize=target, grade=grader
                )
                self.assertEqual(provider["status"], "cancelled")
                self.assertEqual(len(provider["batches"]), receipts)
                self.assertEqual([row["row_id"] for row in rows], ["0", "1"])
                self.assertEqual(len(results), 4)
                self.assertEqual(progress.observed_rows, 2)

    def test_fails_closed_on_inconsistent_target_or_grader_evidence(self):
        grader = Mock(side_effect=AssertionError("provider would be called"))
        with self.assertRaisesRegex(BatchExecutionError, "distinct row_ids"):
            self.execute(pairs=[self.pairs[0]] * 2, grade=grader)
        with self.assertRaisesRegex(BatchExecutionError, "changed pinned row"):
            self.execute(materialize=lambda batch: list(reversed(batch)), grade=grader)
        grader.assert_not_called()
        for response, error in (
            ({"status": "completed"}, "sealed manifest"),
            (
                {
                    "status": "completed",
                    "output_items": [{"row_id": "0"}, {"row_id": "1"}],
                },
                "sealed evaluator manifest",
            ),
        ):
            with (
                self.subTest(error=error),
                self.assertRaisesRegex(ResultNormalizationError, error),
            ):
                self.execute(grade=lambda *_: response)

    def test_shadow_only_grading_obeys_budget_but_cannot_stop_on_scores(self):
        eval_set = replace(self.eval_set, evaluators=self.eval_set.evaluators[:1])
        for budget, expected_rows, expected_reason in (
            (None, 4, None),
            (10, 2, "token_limit_exceeded"),
        ):
            with self.subTest(budget=budget):
                _, _, _, progress = self.execute(
                    eval_set=eval_set,
                    shadow_only_evaluators={"rubric"},
                    policy=EvalStopPolicy(
                        batch_size=2, warmup_rows=1, max_tokens=budget
                    ),
                )
                self.assertEqual(progress.passed_rows, 0)
                self.assertEqual(progress.observed_rows, expected_rows)
                self.assertEqual(
                    (progress.stop_reason or {}).get("type"), expected_reason
                )

    def test_local_only_fallback_evidence_obeys_suite_policy(self):
        calls = Mock(
            side_effect=AssertionError("deterministic metrics need no provider")
        )
        batch = [
            self.pairs[0],
            replace(
                self.pairs[1],
                metadata={
                    "row_id": "1",
                    "base_row_id": "scenario-source",
                    "eval_target_fallback_used": True,
                },
            ),
        ]
        for production in (False, True):
            eval_set = replace(
                self.eval_set,
                evaluators=self.eval_set.evaluators[1:],
                metadata={"fallback_policy": "production"} if production else {},
            )
            _, results, rows, progress = self.execute(
                pairs=batch, eval_set=eval_set, grade=calls
            )
            self.assertEqual(progress.passed_rows, 2 if production else 1)
            self.assertEqual(rows[1]["source_row_id"], "scenario-source")
            self.assertEqual(
                results[1].outcome == "inconclusive_infrastructure", not production
            )
        calls.assert_not_called()
