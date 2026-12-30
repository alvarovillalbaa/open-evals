"""Pairing and coverage checks for the general-purpose regression policy."""

from itertools import product
import unittest

from open_evals_engine.comparison import (
    ComparisonKey,
    Measurement,
    RegressionPolicy,
    build_flip_matrix,
    mean_score_delta,
)


class FlipMatrixTests(unittest.TestCase):
    def test_indeterminate_verdict_blocks_the_default_policy(self):
        stable = Measurement(ComparisonKey("stable", "judge"), True, 100)
        before = Measurement(ComparisonKey("critical", "judge"), True, 100, True)
        unknown = Measurement(before.key, None, critical=True)

        for left, right in ((before, unknown), (unknown, before), (unknown, unknown)):
            with self.subTest(left=left.passed, right=right.passed):
                matrix = build_flip_matrix([stable, left], [stable, right])
                self.assertEqual(matrix.indeterminate, ("critical::judge",))
                self.assertEqual((matrix.paired, matrix.regression), (1, 0))
                self.assertFalse(RegressionPolicy().evaluate(matrix)["passed"])
                self.assertTrue(
                    RegressionPolicy(allow_unpaired=True).evaluate(matrix)["passed"]
                )
        no_pairs = build_flip_matrix([before], [unknown])
        self.assertFalse(
            RegressionPolicy(allow_unpaired=True).evaluate(no_pairs)["passed"]
        )

    def test_duplicate_keys_are_rejected_before_filtering_any_measurement(self):
        key = ComparisonKey("row", "judge", "revision", "span")
        observed = Measurement(key, False, 0)
        replacement = Measurement(key, None)
        for compare in (build_flip_matrix, mean_score_delta):
            for duplicates in (
                [observed, replacement],
                [replacement, observed],
                [observed, observed],
            ):
                for side, left, right in (
                    ("baseline", duplicates, [observed]),
                    ("candidate", [observed], duplicates),
                ):
                    with (
                        self.subTest(compare=compare.__name__, side=side),
                        self.assertRaisesRegex(
                            ValueError, f"duplicate {side} measurement key"
                        ),
                    ):
                        compare(iter(left), iter(right))

    def test_different_revisions_and_units_remain_distinct_full_keys(self):
        one, two, three = (
            Measurement(ComparisonKey("row", "judge", revision, unit), True, 100)
            for revision, unit in (("r1", "span-a"), ("r2", "span-a"), ("r2", "span-b"))
        )
        self.assertEqual(
            build_flip_matrix([one, two, three], [three, two, one]).paired, 3
        )
        changed = build_flip_matrix([one, two], [one, three])
        self.assertEqual(len(changed.unpaired_baseline), 1)
        self.assertEqual(len(changed.unpaired_candidate), 1)
        self.assertFalse(RegressionPolicy().evaluate(changed)["passed"])

    def test_mean_score_delta_preserves_a_small_effect_after_cancellation(self):
        tiny = 2.0**-55
        keys = [ComparisonKey(key, "judge") for key in ("a", "b", "c")]
        before = [Measurement(key, True, score) for key, score in zip(keys, (0, 0, 1))]
        after = [
            Measurement(key, True, score) for key, score in zip(keys, (1, tiny, 0))
        ]
        for left, right in ((before, after), (before[::-1], after[::-1])):
            self.assertEqual(mean_score_delta(left, right), tiny / 3)

    def test_default_coverage_matches_an_exhaustive_three_row_oracle(self):
        absent = object()
        states = (absent, None, False, True)
        keys = tuple(ComparisonKey(str(index), "judge") for index in range(3))
        policy = RegressionPolicy()

        def records(values):
            return [
                Measurement(key, value, critical=index == 0)
                for index, (key, value) in enumerate(zip(keys, values))
                if value is not absent
            ]

        for scenario in product(states, repeat=6):
            left, right = scenario[:3], scenario[3:]
            known_pairs = [
                (a, b)
                for a, b in zip(left, right)
                if type(a) is bool and type(b) is bool
            ]
            regressions = known_pairs.count((True, False))
            before_only = sum(
                a is not absent and b is absent for a, b in zip(left, right)
            )
            after_only = sum(
                a is absent and b is not absent for a, b in zip(left, right)
            )
            unknown_pairs = sum(
                a is not absent and b is not absent and (a is None or b is None)
                for a, b in zip(left, right)
            )
            matrix = build_flip_matrix(records(left), records(right))
            self.assertEqual(
                (matrix.paired, matrix.regression, matrix.improvement),
                (len(known_pairs), regressions, known_pairs.count((False, True))),
                scenario,
            )
            self.assertEqual(
                (
                    len(matrix.unpaired_baseline),
                    len(matrix.unpaired_candidate),
                    len(matrix.indeterminate),
                ),
                (before_only, after_only, unknown_pairs),
                scenario,
            )
            expected = bool(known_pairs) and not (
                regressions or before_only or after_only or unknown_pairs
            )
            self.assertEqual(policy.evaluate(matrix)["passed"], expected, scenario)


if __name__ == "__main__":
    unittest.main()
