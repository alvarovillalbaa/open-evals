import json
import unittest
from copy import deepcopy
from dataclasses import replace
from pathlib import Path

from test_judge_score_calibration import (
    projected_repeatability_fixture,
    repeatability_fixture,
)
from test_pairwise_qualification import (
    fixture as pairwise_fixture,
    pairwise_suite,
    projected_result,
    suite_result,
)
from test_release_sources import (
    attach_heldout_release_calibration,
    attach_judge_archive_calibration,
)
from test_release_evidence import projected_repeatability_release_case
from test_repository_behavior import repository_calibration

from open_evals_engine.artifacts import ArtifactError
from open_evals_engine.calibration.judge_repeatability_projection import (
    project_judge_repeatability,
)
from open_evals_engine.calibration.paired import prepare_pair_suite
from open_evals_engine.change_impact import REQUEST_SCHEMA, project_change_impact
from open_evals_engine.comparison.release import (
    PRIVATE_CALIBRATED_PLAN_SCHEMA,
    PRIVATE_CALIBRATED_RECORD_SCHEMA,
    STAGED_PROJECTED_PLAN_SCHEMA,
    STAGED_PROJECTED_RECORD_SCHEMA,
    compare_release_runs,
    compare_release_sources,
    prepare_repository_release_sources,
    verify_release_comparison,
    verify_release_sources,
)
from open_evals_engine.comparison.release_evidence import (
    check_release_evidence,
    prepare_release_evidence,
)
from open_evals_engine.comparison.repository_evidence import (
    EvaluationComparisonError,
    RepositoryRunEvidence,
    compare_repository_evidence,
    prepare_repository_comparison,
    prepare_staged_repository_comparison,
)

BUILD_71_PROOF = (
    Path(__file__).resolve().parents[3]
    / "docs/results/2026/11-27/repository-wheel-bound-release/release-proof.json"
)


def routed_check(target, verification, calibration):
    behavior = {"paths": ["behavior.py"], "prefixes": []}
    instrument = {"paths": ["judge.py"], "prefixes": []}
    impact = project_change_impact(
        {
            "schema": REQUEST_SCHEMA,
            "changed_paths": ["behavior.py", "judge.py"],
            "policy": {
                "behavior": behavior,
                "instrument": instrument,
                "static": {"paths": [], "prefixes": []},
                "model_routes": [{"match": behavior, "targets": [target]}],
                "calibration_routes": [{"match": instrument, "targets": [target]}],
            },
        }
    )
    pin = {
        "record": impact,
        "expected_request_fingerprint": impact["request_fingerprint"],
    }
    sealed = prepare_release_evidence(
        {
            "impact": pin,
            "comparison_plans": {target: verification["expected_plan_fingerprint"]},
            "calibration_plans": {target: calibration["plan_fingerprint"]},
        }
    )
    return {
        **sealed,
        "impact": pin,
        "comparisons": {target: verification},
        "calibrations": {target: calibration},
    }


class RepositoryReleaseEvidenceTests(unittest.TestCase):
    def fixture(self, run_id, behavior, result_hash, *, passed, score):
        checksum = behavior * 64
        return RepositoryRunEvidence(
            run_id=run_id,
            target="support",
            behavior_commit=f"commit-{behavior}",
            behavior_checksum=checksum,
            result_checksum=result_hash * 64,
            execution_status="succeeded",
            evaluator_name="support-quality",
            protocol={"dataset": "fixture-revision", "private": "protocol-private"},
            result={
                "evaluation_run_id": run_id,
                "status": "passed",
                "repository_execution": {
                    "evaluation_execution_id": run_id,
                    "behavior_commit": f"commit-{behavior}",
                    "behavior_checksum": checksum,
                    "instrument_commit": "judge-release",
                    "instrument_checksum": "e" * 64,
                    "mode": "registered_behavior_overlay",
                },
                "executed_row_ids": ["source-row-private"],
                "row_gate_summary": {
                    "rows": [
                        {
                            "row_id": "source-row-private",
                            "weighted_score": score,
                            "passed": passed,
                            "critical_failures": [] if passed else ["critical"],
                        }
                    ]
                },
                "agent_gate": {"score": score},
                "ci_gate": {"final_decision": "pass"},
                "rows": [{"text": "output-private"}],
            },
        )

    def setUp(self):
        self.pair = {
            "baseline": self.fixture("baseline", "a", "c", passed=True, score=91),
            "candidate": self.fixture("candidate", "b", "d", passed=False, score=92),
            "instrument_commit": "judge-release",
        }

    def test_export_has_fresh_shared_row_ids_and_replays_the_same_verdict(self):
        first = prepare_repository_comparison(**self.pair)
        second = prepare_repository_comparison(**self.pair)
        for plan in (first, second):
            self.assertEqual(
                plan["baseline"]["executed_row_ids"],
                plan["candidate"]["executed_row_ids"],
            )
            for private in ("source-row-private", "protocol-private", "output-private"):
                self.assertNotIn(private, json.dumps(plan))
            record = compare_release_runs(plan)
            self.assertEqual(record["report"], compare_repository_evidence(**self.pair))
            self.assertEqual(record["report"]["reasons"], ["critical_row_regression"])
            self.assertTrue(verify_release_comparison(record)["verified"])
        self.assertNotEqual(
            first["baseline"]["executed_row_ids"],
            second["baseline"]["executed_row_ids"],
        )

    def test_export_and_report_stop_when_the_authoritative_protocol_differs(self):
        self.pair["candidate"] = replace(
            self.pair["candidate"], protocol={"dataset": "other-revision"}
        )
        for compare in (compare_repository_evidence, prepare_repository_comparison):
            with self.subTest(compare=compare.__name__):
                with self.assertRaisesRegex(EvaluationComparisonError, "pins"):
                    compare(**self.pair)

    def test_host_exports_retain_the_policy_and_block_insufficient_evidence(self):
        policy = {
            "expected_pairs": 2,
            "minimum_pairs": 2,
            "confidence": 0.95,
            "minimum_candidate_pass_rate_lower_bound": 80,
            "minimum_mean_delta_lower_bound": 0,
        }
        projection = prepare_repository_comparison(
            **self.pair, paired_statistics=policy
        )
        bound = prepare_staged_repository_comparison(
            **self.wheel_bound_arguments(), paired_statistics=policy
        )
        self.assertEqual(projection["paired_statistics"], policy)
        self.assertEqual(bound["plan"]["paired_statistics"], policy)
        direct = compare_release_runs(projection)
        verified = compare_release_sources(
            {"plan": bound["plan"], "sources": bound["sources"]}
        )
        for record in (direct, verified["comparison"]):
            report = record["report"]
            self.assertEqual(record["decision"], "fail")
            self.assertIn("paired_sample_size_mismatch", report["reasons"])
            self.assertIn("insufficient_paired_samples", report["reasons"])
            self.assertEqual(report["paired_statistics"]["missing_pairs"], 1)
            self.assertIsNone(
                report["paired_statistics"]["candidate_pass_rate_lower_bound"]
            )
        self.assertTrue(
            verify_release_sources(
                {
                    "record": verified,
                    "sources": bound["sources"],
                    "expected_plan_fingerprint": bound["plan_fingerprint"],
                }
            )["verified"]
        )

    def wheel_bound_arguments(self):
        staged = json.loads(BUILD_71_PROOF.read_bytes())["record"]["plan"]
        pair = staged["repository_pair"]
        arguments = {
            "instrument_commit": staged["instrument_commit"],
            "repository_proof": {
                "pair": pair,
                "expected_pair_fingerprint": pair["fingerprint"],
                "staged_execution": staged["staged_execution"],
            },
        }
        for side in ("baseline", "candidate"):
            run = self.pair[side]
            receipt = arguments["repository_proof"]["staged_execution"][side]["receipt"]
            arguments[side] = replace(
                run,
                target=pair["target"],
                behavior_commit=pair[side]["commit"],
                behavior_checksum=pair[side]["behavior_checksum"],
                result={**run.result, "repository_execution": receipt["execution"]},
            )
        return arguments

    def test_wheel_bound_host_projection_replays_without_private_results(self):
        arguments = self.wheel_bound_arguments()
        prepared = prepare_staged_repository_comparison(**arguments)
        self.assertEqual(prepared["plan"]["schema"], STAGED_PROJECTED_PLAN_SCHEMA)
        for private in ("source-row-private", "protocol-private", "output-private"):
            self.assertNotIn(private, json.dumps(prepared))
        request = {"plan": prepared["plan"], "sources": prepared["sources"]}
        record = compare_release_sources(request)
        self.assertEqual(record["schema"], STAGED_PROJECTED_RECORD_SCHEMA)
        expected = dict(arguments)
        expected.pop("repository_proof")
        self.assertEqual(
            record["comparison"]["report"], compare_repository_evidence(**expected)
        )
        self.assertTrue(
            verify_release_sources(
                {
                    "record": record,
                    "sources": prepared["sources"],
                    "expected_plan_fingerprint": prepared["plan_fingerprint"],
                }
            )["verified"]
        )
        candidate = arguments["candidate"]
        changed = {
            **candidate.result["repository_execution"],
            "engine_wheel_sha256": "0" * 64,
        }
        with self.assertRaisesRegex(
            ArtifactError, "repository_release_saved_execution_mismatch"
        ):
            prepare_staged_repository_comparison(
                **{
                    **arguments,
                    "candidate": replace(
                        candidate,
                        result={**candidate.result, "repository_execution": changed},
                    ),
                }
            )
        with self.assertRaisesRegex(ArtifactError, "release_projection_pin_mismatch"):
            compare_release_sources(
                {
                    **request,
                    "sources": {
                        **request["sources"],
                        "candidate": {**request["sources"]["candidate"], "score": 100},
                    },
                }
            )

    def test_private_release_requires_and_replays_compact_pairwise_evidence(self):
        self.pair["candidate"] = self.fixture(
            "candidate", "b", "d", passed=True, score=92
        )
        arguments = self.wheel_bound_arguments()
        target = arguments["candidate"].target
        qualification, study, review = pairwise_fixture(64)
        aliases = {
            "preferences": {
                row: f"private-calibration-{row}" for row in review["row_ids"]
            }
        }
        original_suite = pairwise_suite(
            suite_result(qualification, study, review), target
        )
        arguments["repository_proof"].update(
            calibration=original_suite, calibration_case_ids=aliases
        )
        with self.assertRaisesRegex(
            ArtifactError, "private_release_requires_pairwise_projection"
        ):
            prepare_staged_repository_comparison(**arguments)

        suite = pairwise_suite(projected_result(qualification, study, review), target)
        arguments["repository_proof"]["calibration"] = suite
        prepared = prepare_staged_repository_comparison(**arguments)
        self.assertEqual(prepared["plan"]["schema"], PRIVATE_CALIBRATED_PLAN_SCHEMA)
        raw = json.dumps(prepared)
        for private in (
            "baseline-case-0",
            "candidate-case-0",
            "Choose the best answer.",
            "private-calibration-case-0",
            "source-row-private",
        ):
            self.assertNotIn(private, raw)
        record = compare_release_sources(
            {key: prepared[key] for key in ("plan", "sources")}
        )
        verification = {
            "record": record,
            "sources": prepared["sources"],
            "expected_plan_fingerprint": prepared["plan_fingerprint"],
        }
        self.assertEqual(record["decision"], "pass")
        self.assertTrue(verify_release_sources(verification)["verified"])
        self.assertEqual(
            check_release_evidence(routed_check(target, verification, suite))[
                "decision"
            ],
            "pass",
        )
        aliases["preferences"]["case-0"] = "source-row-private"
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            prepare_staged_repository_comparison(**arguments)

    def test_private_release_projection_rejects_preview_repeatability(self):
        arguments = self.wheel_bound_arguments()
        target = arguments["candidate"].target
        _, calibration = repeatability_fixture(trial_count=9, flip_limit=60)
        release = {"plan": {"target": target}, "sources": {}}
        attach_judge_archive_calibration(release, calibration)
        arguments["repository_proof"].update(
            calibration=release["sources"]["calibration"],
            calibration_case_ids={"rubric": {"one": "separate-1", "two": "separate-2"}},
        )
        with self.assertRaisesRegex(
            ArtifactError, "judge_score_repeatability_release_requires_ten_trials"
        ):
            prepare_staged_repository_comparison(**arguments)

    def test_private_release_replays_projected_repeatability_and_checks_canonical_rows(
        self,
    ):
        self.pair["candidate"] = self.fixture(
            "candidate", "b", "d", passed=True, score=92
        )
        arguments = self.wheel_bound_arguments()
        target = arguments["candidate"].target
        private = projected_repeatability_fixture(trial_count=10, flip_limit=60)
        exported = project_judge_repeatability(private)
        source = projected_repeatability_release_case(
            {
                "projection": exported["projection"],
                "expected_projection_fingerprint": exported["fingerprint"],
            },
        )
        suite = source["sources"]["calibration"]
        sealed = prepare_pair_suite({**suite["plan"], "target": target})
        suite.update(plan=sealed["plan"], plan_fingerprint=sealed["fingerprint"])
        aliases = {"rubric": {"a" * 64: "separate-1", "b" * 64: "separate-2"}}
        arguments["repository_proof"].update(
            calibration=suite, calibration_case_ids=aliases
        )
        prepared = prepare_staged_repository_comparison(**arguments)
        self.assertEqual(prepared["plan"]["schema"], PRIVATE_CALIBRATED_PLAN_SCHEMA)
        self.assertNotIn("private context", json.dumps(prepared))
        record = compare_release_sources(
            {key: prepared[key] for key in ("plan", "sources")}
        )
        self.assertEqual(record["decision"], "pass")
        self.assertTrue(
            verify_release_sources(
                {
                    "record": record,
                    "sources": prepared["sources"],
                    "expected_plan_fingerprint": prepared["plan_fingerprint"],
                }
            )["verified"]
        )
        aliases["rubric"]["a" * 64] = "source-row-private"
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            prepare_staged_repository_comparison(**arguments)

    def test_private_calibration_blocks_overlap_under_different_case_names(self):
        self.pair["candidate"] = self.fixture(
            "candidate", "b", "d", passed=True, score=92
        )
        arguments = self.wheel_bound_arguments()
        target = arguments["candidate"].target
        uncalibrated = prepare_staged_repository_comparison(**arguments)
        calibration = repository_calibration(target)
        aliases = {"quality": {"r1": "holdout-private-a", "r2": "holdout-private-b"}}
        arguments["repository_proof"].update(
            calibration=calibration, calibration_case_ids=aliases
        )
        prepared = prepare_staged_repository_comparison(**arguments)
        self.assertEqual(prepared["plan"]["schema"], PRIVATE_CALIBRATED_PLAN_SCHEMA)
        for private in ("source-row-private", "holdout-private-a", "holdout-private-b"):
            self.assertNotIn(private, json.dumps(prepared))
        another = prepare_staged_repository_comparison(**arguments)
        self.assertNotEqual(
            prepared["plan"]["calibration_cohort"],
            another["plan"]["calibration_cohort"],
        )
        request = {"plan": prepared["plan"], "sources": prepared["sources"]}
        record = compare_release_sources(request)
        self.assertEqual(
            (record["schema"], record["decision"]),
            (PRIVATE_CALIBRATED_RECORD_SCHEMA, "pass"),
        )
        verification = {
            "record": record,
            "sources": request["sources"],
            "expected_plan_fingerprint": prepared["plan_fingerprint"],
        }
        self.assertTrue(verify_release_sources(verification)["verified"])
        self.assertEqual(
            check_release_evidence(routed_check(target, verification, calibration))[
                "decision"
            ],
            "pass",
        )

        old_record = compare_release_sources(
            {key: uncalibrated[key] for key in ("plan", "sources")}
        )
        old_verification = {
            "record": old_record,
            "sources": uncalibrated["sources"],
            "expected_plan_fingerprint": uncalibrated["plan_fingerprint"],
        }
        with self.assertRaisesRegex(
            ArtifactError, "private_calibration_cohort_required"
        ):
            check_release_evidence(routed_check(target, old_verification, calibration))
        with self.assertRaisesRegex(
            ArtifactError, "private_calibration_cohort_required"
        ):
            prepare_repository_release_sources(
                {
                    **{
                        key: arguments["repository_proof"][key]
                        for key in (
                            "pair",
                            "expected_pair_fingerprint",
                            "staged_execution",
                        )
                    },
                    **{
                        key: prepared["plan"][key]
                        for key in (
                            "baseline",
                            "candidate",
                            "absolute_threshold",
                            "maximum_regression",
                            "calibration_plan_fingerprint",
                        )
                    },
                }
            )

        # The alias is unrelated to the private release row name.
        aliases["quality"]["r1"] = "source-row-private"
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            prepare_staged_repository_comparison(**arguments)

        missing = {**request, "sources": {**request["sources"], "calibration": None}}
        self.assertEqual(compare_release_sources(missing)["decision"], "fail")
        changed = deepcopy(request)
        changed["sources"]["calibration"]["results"] = {}
        with self.assertRaisesRegex(
            ArtifactError, "private_calibration_evidence_pin_mismatch"
        ):
            compare_release_sources(changed)
        changed = deepcopy(request)
        changed["plan"]["calibration_cohort"]["case_tokens"]["quality"].pop()
        with self.assertRaisesRegex(
            ArtifactError, "private_calibration_cohort_mismatch"
        ):
            compare_release_sources(changed)
        changed = deepcopy(request)
        release_id = prepared["sources"]["candidate"]["executed_row_ids"][0]
        tokens = changed["plan"]["calibration_cohort"]["case_tokens"]["quality"]
        tokens[0] = release_id
        tokens.sort()
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            compare_release_sources(changed)

    def test_private_calibration_covers_fit_and_holdout_aliases(self):
        arguments = self.wheel_bound_arguments()
        fixture = {"plan": {"target": arguments["candidate"].target}, "sources": {}}
        attach_heldout_release_calibration(fixture)
        calibration = fixture["sources"]["calibration"]
        record = calibration["results"]["human"]["record"]
        fit_ids = [row["id"] for row in record["fit"]["plan"]["calibration_rows"]]
        holdout_ids = [row["id"] for row in record["holdout_rows"]]
        aliases = {
            alias: f"private-{index}"
            for index, alias in enumerate(fit_ids + holdout_ids)
        }
        arguments["repository_proof"].update(
            calibration=calibration,
            calibration_case_ids={"human": aliases},
        )
        prepared = prepare_staged_repository_comparison(**arguments)
        self.assertEqual(
            len(prepared["plan"]["calibration_cohort"]["case_tokens"]["human"]),
            len(aliases),
        )
        for alias in (fit_ids[0], holdout_ids[0]):
            with (
                self.subTest(alias=alias),
                self.assertRaisesRegex(
                    ArtifactError, "calibration_release_cohort_overlap"
                ),
            ):
                arguments["repository_proof"]["calibration_case_ids"] = {
                    "human": {**aliases, alias: "source-row-private"}
                }
                prepare_staged_repository_comparison(**arguments)
