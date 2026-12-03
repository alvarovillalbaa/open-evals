import unittest
from dataclasses import replace

from open_evals_engine.aggregation.reporting import EvaluationReportError
from open_evals_engine.batch_execution import execute_row_batches
from open_evals_engine.batch_reporting import (
    PartialEvaluationCoverage,
    finalize_batched_run,
)
from open_evals_engine.batching import EvalStopPolicy
from open_evals_engine.contracts import (
    EvalCase,
    EvalDatasetContract,
    EvalSetContract,
    EvalThreshold,
    MetricResult,
    MetricSpec,
)


class BatchReportingTests(unittest.TestCase):
    def setUp(self):
        self.pairs = [
            EvalCase(input="fixture", metadata={"row_id": "row-a"}),
            EvalCase(input="fixture", metadata={"row_id": "row-b"}),
        ]
        self.eval_set = EvalSetContract(
            name="fixture",
            target_slug="fixture",
            evaluators=(MetricSpec(name="quality", metric_id="llm_rubric"),),
            metadata={
                "benchmark_id": "benchmark",
                "benchmark_comparability": {"status": "internal_only"},
            },
        )
        self.dataset = EvalDatasetContract(
            name="fixture", dataset_kind="calibration", required=False
        )

    def observations(self, *, count=2, status="completed", policy=None, tokens=2):
        policy = policy or EvalStopPolicy(batch_size=2, math_early_stop=False)
        progress = policy.start(total_rows=len(self.pairs), threshold=80)
        if count:
            progress = progress.record_batch(
                row_count=count, passed_rows=count, tokens=tokens, usage_available=True
            )
        rows = [{"row_id": pair.row_id} for pair in self.pairs[:count]]
        results = [
            MetricResult(
                evaluator_name="quality",
                row_id=row["row_id"],
                dataset_name=self.dataset.name,
                value=100,
                passed=True,
            )
            for row in rows
        ]
        return {"status": status}, results, rows, progress

    def report(self, observations, **options):
        return finalize_batched_run(
            observations,
            pairs=self.pairs,
            eval_set=self.eval_set,
            dataset=self.dataset,
            **options,
        )

    def assert_withheld(self, report, reason):
        self.assertEqual(report["status"], "withheld")
        self.assertEqual(report["final_report"]["comparability"], reason)
        self.assertEqual(report["final_report"]["recommended_action"], "review")
        for gate in ("agent_gate", "ci_gate"):
            self.assertFalse(report[gate]["passed"])
            self.assertEqual(report[gate]["final_decision"], "withhold")

    def test_complete_run_recommends_deploy_and_keeps_benchmark_provenance(self):
        report = self.report(self.observations())
        self.assertEqual(report["status"], "passed")
        self.assertEqual(report["final_report"]["recommended_action"], "deploy")
        self.assertEqual(report["final_report"]["comparability"], "internal_only")
        self.assertEqual(report["benchmark"]["benchmark_id"], "benchmark")
        self.assertFalse(report["dataset_gates"][0]["details"]["required"])
        self.assertEqual(report["unrun_row_ids"], [])

    def test_authority_cancellation_and_coverage_have_distinct_terminal_results(self):
        shadow = self.report(self.observations(), shadow_only_evaluators={"quality"})
        self.assert_withheld(shadow, "inconclusive")
        self.assertTrue(shadow["evaluator_gates"][0]["shadow_only"])
        self.assertEqual(shadow["evaluator_gates"][0]["final_decision"], "pass")

        incomplete = self.report(self.observations(count=1))
        self.assert_withheld(incomplete, "partial_row_execution")
        self.assertEqual(incomplete["unrun_row_ids"], ["row-b"])

        complete_over_budget = self.report(
            self.observations(policy=EvalStopPolicy(batch_size=2, max_tokens=1))
        )
        self.assert_withheld(complete_over_budget, "execution_policy_stop")
        self.assertEqual(complete_over_budget["unrun_row_ids"], [])

        coverage = PartialEvaluationCoverage(("quality",), ("outside-judge",))
        reduced = self.report(self.observations(count=1), partial_coverage=coverage)
        self.assert_withheld(reduced, "partial_local_only")
        self.assertFalse(reduced["coverage"]["promotion_eligible"])
        self.assertEqual(reduced["coverage"]["excluded_evaluators"], ["outside-judge"])

        cancelled = self.report(
            self.observations(count=1, status="cancelled"), partial_coverage=coverage
        )
        self.assertEqual(cancelled["status"], "cancelled")
        self.assertEqual(
            cancelled["final_report"]["comparability"], "cancelled_execution"
        )
        self.assertEqual(cancelled["executed_row_ids"], ["row-a"])
        self.assertNotIn("agent_gate", cancelled)

    def test_an_inconclusive_authorized_grade_withholds_an_otherwise_complete_run(self):
        provider, results, rows, progress = self.observations()
        inconclusive = replace(
            results[0], passed=None, value=None, outcome="failed_verifier"
        )
        report = self.report((provider, [inconclusive, results[1]], rows, progress))
        self.assert_withheld(report, "inconclusive")
        self.assertEqual(report["final_report"]["inconclusive_count"], 1)

    def test_retrieval_reports_block_on_any_applicable_missing_or_unauthorized_evidence(
        self,
    ):
        authority = MetricSpec(
            "authority", "retrieval_unauthorized_rate", (EvalThreshold("low", 40),)
        )
        citations = MetricSpec(
            "citations", "retrieval_citation_coverage", (EvalThreshold("full", 100),)
        )
        approved = {"authorized_documents": ["approved"]}
        clean = {**approved, "retrieved_documents": ["approved"]}
        leaked = {**approved, "retrieved_documents": ["approved", "foreign"]}
        empty = {**approved, "retrieved_documents": []}
        cited = {**clean, "cited_documents": ["approved"]}
        cases = (
            ("missing", authority, (approved,), "hard_fail", (None,), (False,)),
            (
                "mixed missing",
                authority,
                (clean, approved),
                "hard_fail",
                (100, None),
                (True, False),
            ),
            (
                "missing citations",
                citations,
                (cited, clean),
                "hard_fail",
                (100, None),
                (True, False),
            ),
            (
                "leak above threshold",
                authority,
                (clean, leaked),
                "hard_fail",
                (100, 50),
                (True, False),
            ),
            (
                "clean and empty",
                authority,
                (clean, empty),
                "pass",
                (100, 100),
                (True, True),
            ),
        )

        def unexpected_grader(*_args):
            self.fail("Retrieval scoring used a provider")

        for label, spec, evidence, decision, values, row_passes in cases:
            with self.subTest(case=label):
                pairs = [
                    EvalCase(
                        input="fixture",
                        output="answer",
                        metadata={**metadata, "row_id": f"row-{index}"},
                    )
                    for index, metadata in enumerate(evidence)
                ]
                eval_set = replace(
                    self.eval_set,
                    evaluators=(spec,),
                    eval_set_threshold=EvalThreshold("lenient_suite", 40),
                )
                execution = execute_row_batches(
                    pairs=pairs,
                    eval_set=eval_set,
                    dataset=self.dataset,
                    policy=EvalStopPolicy(batch_size=2, math_early_stop=False),
                    threshold=40,
                    materialize=list,
                    grade=unexpected_grader,
                    should_cancel=lambda: False,
                )
                report = finalize_batched_run(
                    execution,
                    pairs=pairs,
                    eval_set=eval_set,
                    dataset=self.dataset,
                )
                self.assertEqual(report["final_report"]["final_decision"], decision)
                self.assertEqual(tuple(result.value for result in execution[1]), values)
                self.assertEqual(
                    tuple(row["passed"] for row in report["row_gate_summary"]["rows"]),
                    row_passes,
                )
                self.assertEqual(execution[3].passed_rows, sum(row_passes))
                if label == "missing":
                    self.assertIsNone(report["final_report"]["final_weighted_score"])

    def test_rejects_changed_prefix_and_foreign_or_duplicate_measurements(self):
        provider, results, rows, progress = self.observations()
        for altered in (
            (provider, results, rows[::-1], progress),
            (provider, results, rows, replace(progress, observed_rows=1)),
            (provider, [replace(results[0], evaluator_name="foreign")], rows, progress),
            (provider, [replace(results[0], row_id="unsealed")], rows, progress),
            (provider, [results[0], results[0]], rows, progress),
        ):
            with (
                self.subTest(altered=altered),
                self.assertRaises(EvaluationReportError),
            ):
                self.report(altered)
