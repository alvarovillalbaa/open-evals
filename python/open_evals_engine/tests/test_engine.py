"""Exercise the engine without any application or provider dependencies."""

from __future__ import annotations

import ast
import importlib
import pkgutil
import sys
import unittest
from collections.abc import Iterator
from importlib.resources import files
from importlib.resources.abc import Traversable

import open_evals_engine
from open_evals_engine.aggregation import evaluate_evaluator_gate
from open_evals_engine.batching import EvalStopPolicy
from open_evals_engine.calibration import compare_golden_calibration_paired
from open_evals_engine.contracts import EvalThreshold, MetricResult, MetricSpec
from open_evals_engine.contracts.sampling import seeded_sample
from open_evals_engine.evaluators import UnsupportedMetricError
from open_evals_engine.evaluators.execution import (
    MetricExecutionError,
    execute_metric,
    is_core_executable,
)
from open_evals_engine.evaluators.retrieval import RetrievalError
from open_evals_engine.evidence import ANSWER_KEY_PATHS, DEFAULT_JUDGE_VIEW


def _python_sources(directory: Traversable) -> Iterator[Traversable]:
    for path in directory.iterdir():
        if path.name == "__pycache__":
            continue
        if path.is_dir():
            yield from _python_sources(path)
        elif path.name.endswith(".py"):
            yield path


class EngineTests(unittest.TestCase):
    def test_every_module_imports_in_the_standalone_package(self):
        modules = list(
            pkgutil.walk_packages(
                open_evals_engine.__path__, f"{open_evals_engine.__name__}."
            )
        )
        self.assertGreaterEqual(len(modules), 25)
        for module in modules:
            with self.subTest(module=module.name):
                importlib.import_module(module.name)

    def test_imports_are_standard_library_or_package_local(self):
        package = files(open_evals_engine)
        allowed = sys.stdlib_module_names | {open_evals_engine.__name__}
        sources = list(_python_sources(package))
        self.assertGreaterEqual(len(sources), 25)
        for path in sources:
            tree = ast.parse(path.read_text(encoding="utf-8"))
            yaml_loader_nodes = set()
            if str(path) == str(package.joinpath("yaml_datasets.py")):
                decoder = next(
                    node
                    for node in tree.body
                    if isinstance(node, ast.FunctionDef)
                    and node.name == "read_yaml_rows"
                )
                yaml_loader_nodes = set(ast.walk(decoder))
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    imports = [alias.name for alias in node.names]
                elif isinstance(node, ast.ImportFrom) and node.level == 0:
                    imports = [node.module]
                else:
                    continue
                allowed_here = (
                    allowed | {"yaml"} if node in yaml_loader_nodes else allowed
                )
                for imported in imports:
                    self.assertIn(
                        imported.split(".")[0], allowed_here, f"{path}:{node.lineno}"
                    )

    def test_deterministic_metrics_execute_the_expected_implementations(self):
        vectors = (
            (
                "rouge_l",
                "arrival confirmed",
                {"reference": "arrival confirmed"},
                True,
                1.0,
            ),
            ("json_valid", "{invalid", {}, False, 0.0),
            (
                "trajectory_tool_args_match",
                None,
                {
                    "tool": "lookup",
                    "expected": {"id": "case-7"},
                    "trace": [{"name": "lookup", "arguments": {"id": "case-7"}}],
                },
                True,
                1.0,
            ),
            (
                "retrieval_recall_at_k",
                ["doc-2", "doc-1"],
                {"relevant": ["doc-1"], "k": 1, "threshold": 1.0},
                False,
                0.0,
            ),
            ("latency_budget", None, {"observed": 800, "maximum": 500}, False, 0.0),
        )
        for metric, output, params, passed, score in vectors:
            with self.subTest(metric=metric):
                result = execute_metric(metric, output, params)
                self.assertEqual((result.passed, result.score), (passed, score))

    def test_unsupported_and_missing_evidence_remain_distinct_from_failed_metrics(self):
        self.assertFalse(is_core_executable("llm_rubric"))
        with self.assertRaises(UnsupportedMetricError):
            execute_metric("llm_rubric", "An answer")
        with self.assertRaises(MetricExecutionError):
            execute_metric("rouge_l", "An answer")

    def test_retrieval_quality_scores_only_captured_documents(self):
        duplicate = "retrieval_duplicate_rate"
        freshness = "retrieval_freshness"
        ranking = ["fresh", "fresh", "old"]
        dates = {"fresh": "2026-10-26", "old": "2026-10-25"}
        params = {"document_dates": dates, "as_of": "2026-11-25", "max_age_days": 30}
        result = execute_metric(duplicate, ranking, {"threshold": 0.75})
        self.assertAlmostEqual(result.score, 2 / 3)
        self.assertFalse(result.passed)
        self.assertEqual(execute_metric(duplicate, ranking, {"k": 1}).score, 1.0)
        self.assertEqual(execute_metric(duplicate, []).score, 1.0)
        self.assertEqual(execute_metric(freshness, ranking, params).score, 0.5)
        self.assertEqual(
            execute_metric(freshness, ranking, {**params, "k": 2}).score, 1.0
        )
        self.assertEqual(execute_metric(freshness, [], params).score, 0.0)

        for metric, output, invalid in [
            (duplicate, None, {}),
            (duplicate, "doc-id", {}),
            (duplicate, [" "], {}),
            (duplicate, ranking, {"k": True}),
            (freshness, ["unrecorded-doc"], params),
            (freshness, ranking, {**params, "as_of": "20261125"}),
            (freshness, ranking, {**params, "as_of": "2026-10-24"}),
            (freshness, ranking, {**params, "max_age_days": -1}),
        ]:
            with self.subTest(metric=metric, output=output, params=invalid):
                with self.assertRaises(RetrievalError):
                    execute_metric(metric, output, invalid)

    def test_ranked_retrieval_requires_arrays_and_a_positive_integer_cutoff(self):
        recall = "retrieval_recall_at_k"
        reference = {"relevant": ["doc-1"]}
        for output, params in (
            (None, reference),
            ("doc-1", reference),
            ({"doc-1": True}, reference),
            (["doc-1", []], reference),
            (["doc-1"], {"relevant": "doc-1"}),
            (["doc-1"], {**reference, "k": True}),
            (["doc-1"], {**reference, "k": 1.5}),
        ):
            with self.subTest(output=output, params=params):
                with self.assertRaises(RetrievalError):
                    execute_metric(recall, output, params)

        self.assertEqual(
            execute_metric("retrieval_average_precision", [], reference).score, 0.0
        )
        for gain in (-1, True, float("nan"), float("inf")):
            with self.subTest(gain=gain):
                with self.assertRaises(RetrievalError):
                    execute_metric(
                        "retrieval_ndcg", ["doc-1"], {"relevance": {"doc-1": gain}}
                    )

    def test_critical_floor_rejects_a_mean_above_threshold(self):
        spec = MetricSpec(
            "groundedness",
            "rouge_l",
            (EvalThreshold("groundedness", value=80, hard_fail_below=75),),
        )
        gate = evaluate_evaluator_gate(
            spec,
            [
                MetricResult(spec.name, "one", value=100, outcome="passed"),
                MetricResult(spec.name, "two", value=70, outcome="failed_task"),
                MetricResult(spec.name, "three", outcome="inconclusive_infrastructure"),
            ],
        )
        self.assertEqual(gate.score, 85)
        self.assertEqual(gate.final_decision, "hard_fail")
        self.assertEqual(gate.details["inconclusive_count"], 1)

    def test_sampling_and_paired_calibration_preserve_row_identity(self):
        rows = ["one", "two", "three"]
        picked = seeded_sample(rows, limit=2, seed="sealed-cohort")
        self.assertEqual(
            picked, seeded_sample(rows[::-1], limit=2, seed="sealed-cohort")
        )
        result = compare_golden_calibration_paired(
            input_only_rows={"one": 70.0, "two": 80.0},
            with_golden_rows={"two": 78.0, "one": 90.0},
        )
        self.assertEqual(result["final_decision"], "hard_fail")
        self.assertEqual(result["improved_rows"], ["one"])
        self.assertFalse(set(DEFAULT_JUDGE_VIEW.granted_paths()) & ANSWER_KEY_PATHS)

    def test_batch_policy_applies_exact_budget_at_completion_or_before_next_batch(self):
        policy = EvalStopPolicy(batch_size=1, max_cost_usd=0.0000006, max_tokens=10)
        for rows in (2, 3):
            with self.subTest(rows=rows):
                progress = policy.start(total_rows=rows, threshold=0)
                for _ in range(2):
                    progress = progress.record_batch(
                        row_count=1,
                        passed_rows=1,
                        cost_usd=0.0000003,
                        tokens=5,
                        usage_available=True,
                    )
                self.assertEqual((progress.cost_usd, progress.tokens), (0.0000006, 10))
                if rows == 2:
                    self.assertIsNone(progress.stop_reason)
                    self.assertTrue(progress.complete)
                else:
                    self.assertEqual(
                        progress.stop_reason["type"], "cost_limit_exceeded"
                    )
                with self.assertRaisesRegex(ValueError, "cannot accept another batch"):
                    progress.record_batch(row_count=1, passed_rows=1)

        progress = policy.start(total_rows=1, threshold=0).record_batch(
            row_count=1, passed_rows=1
        )
        self.assertEqual(
            progress.stop_reason["type"], "usage_missing_for_budget_enforcement"
        )
        self.assertTrue(progress.complete)

    def test_batch_policy_rejects_invalid_usage_counts_and_config(self):
        progress = EvalStopPolicy(batch_size=2).start(total_rows=3, threshold=80)
        for fields in (
            {"row_count": 3},
            {"passed_rows": True},
            {"tokens": 0.5},
            {"cost_usd": float("inf")},
            {"usage_available": "missing"},
        ):
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                progress.record_batch(**({"row_count": 1, "passed_rows": 1} | fields))


if __name__ == "__main__":
    unittest.main()
