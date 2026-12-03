"""Compare immutable source artifacts through the engine, CLI and worker."""

import json
import os
import shutil
import subprocess
import sys
import unittest
from copy import deepcopy
from hashlib import sha256
from threading import Thread
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from wsgiref.simple_server import make_server

from open_evals_engine.artifacts import (
    BATCHED_PLAN_SCHEMA,
    ArtifactError,
    encode_artifact,
    execute_plan,
)
from open_evals_engine.calibration.heldout import (
    fit_judge_from_reference_cohort,
    qualify_judge_from_reference_cohort,
)
from open_evals_engine.calibration.judge_score_sources import (
    execute_judge_score_calibration,
)
from open_evals_engine.calibration.paired import (
    JUDGE_SCORE_CHECK,
    MIXED_SUITE_PLAN_SCHEMA,
    SUITE_PLAN_SCHEMA,
    check_pair_suite,
    execute_pair_protocol,
    prepare_pair_protocol,
    prepare_pair_suite,
)
from open_evals_engine.comparison.release import (
    CALIBRATED_SOURCE_PLAN_SCHEMA,
    CALIBRATED_SOURCE_RECORD_SCHEMA,
    JUDGE_SCORE_PROJECTION_SCHEMA,
    JUDGE_SCORE_SOURCE,
    OPENAI_EVALS_PROJECTION_SCHEMA,
    SOURCE_PLAN_SCHEMA,
    compare_release_runs,
    compare_release_sources,
    prepare_projected_release_sources,
    project_release_run,
    release_calibration_exclusions,
    verify_release_comparison,
    verify_release_sources,
)
from open_evals_engine.judge_prompt_artifact import (
    CASE_REQUEST_SCHEMA,
    prepare_judge_case,
)
from open_evals_engine.judge_scores import import_judge_scores
from open_evals_engine.openai_evals_archive import import_openai_evals
from open_evals_engine.worker_api import create_app
from test_artifacts import BATCHED_PLAN, PACKAGE, PLAN, TOKEN, QuietHandler
from test_heldout_calibration import fixture as heldout_fixture
from test_heldout_calibration import labeled, reviewed_cohort
from test_judge_score_calibration import collection
from test_judge_score_calibration import fixture as judge_calibration_fixture
from test_judge_score_calibration import admitted_archive
from test_judge_scores import archive_fixture as judge_archive_fixture
from test_openai_evals_archive import fixture as openai_fixture
from test_paired_calibration import fixture as paired_fixture


def digest(value):
    return sha256(encode_artifact(value)).hexdigest()


def native_request(*, critical_regression=True):
    original = json.loads(PLAN.read_bytes())
    candidate = deepcopy(original)
    candidate["rows"][0]["trace"].append(
        {"name": "send_message" if critical_regression else "review_status"}
    )
    sources = {"baseline": execute_plan(original), "candidate": execute_plan(candidate)}
    plan = {
        "schema": SOURCE_PLAN_SCHEMA,
        "target": "confirmations",
        "instrument_commit": "judge-v1",
        "instrument_checksum": digest("approved instrument"),
        "absolute_threshold": 0,
        "maximum_regression": 100,
        **{
            side: {
                "kind": "engine",
                "run_id": side,
                "behavior_checksum": digest(side),
                "result_fingerprint": record["fingerprint"],
            }
            for side, record in sources.items()
        },
    }
    return {"plan": plan, "sources": sources}


def verify_request(request, record):
    return {
        "sources": request["sources"],
        "record": record,
        "expected_plan_fingerprint": digest(request["plan"]),
    }


def paired_statistics_fixture(
    candidate_scores, *, candidate_passes, baseline_passes=None
):
    comparison = compare_release_sources(native_request(critical_regression=False))[
        "comparison"
    ]["plan"]
    count = len(candidate_scores)
    if baseline_passes is None:
        baseline_passes = count
    row_ids = [f"stats-{index:04}" for index in range(count)]
    for arm, scores, passed in (
        ("baseline", [50] * count, baseline_passes),
        ("candidate", candidate_scores, candidate_passes),
    ):
        comparison[arm].update(
            executed_row_ids=row_ids.copy(),
            rows=[
                {
                    "row_id": row_id,
                    "score": score,
                    "passed": index < passed,
                    "critical": False,
                }
                for index, (row_id, score) in enumerate(
                    zip(row_ids, scores, strict=True)
                )
            ],
        )
    comparison["paired_statistics"] = {
        "expected_pairs": count,
        "minimum_pairs": 5,
        "confidence": 0.95,
        "minimum_candidate_pass_rate_lower_bound": 80,
        "minimum_mean_delta_lower_bound": -5,
    }
    return comparison


def calibrated_request(*, critical_regression=False):
    request = native_request(critical_regression=critical_regression)
    pair = paired_fixture("stability", 5, [((80, 80), (81, 81))])
    suite = prepare_pair_suite(
        {
            "schema": SUITE_PLAN_SCHEMA,
            "target": request["plan"]["target"],
            "protocols": {"quality": pair["protocol_fingerprint"]},
        }
    )
    record = execute_pair_protocol(pair)
    request["plan"].update(
        schema=CALIBRATED_SOURCE_PLAN_SCHEMA,
        calibration_plan_fingerprint=suite["fingerprint"],
    )
    request["sources"]["calibration"] = {
        "plan": suite["plan"],
        "plan_fingerprint": suite["fingerprint"],
        "results": {
            "quality": {"record": record, "fingerprint": record["fingerprint"]}
        },
    }
    return request


def replace_pair_source(calibration, source_fingerprint):
    result = calibration["results"]["quality"]
    inputs = deepcopy(result["record"]["input"])
    inputs["pairs"][0]["candidate"]["source_sha256"] = source_fingerprint
    record = execute_pair_protocol(inputs)
    return {
        **calibration,
        "results": {
            "quality": {"record": record, "fingerprint": record["fingerprint"]}
        },
    }


def attach_heldout_release_calibration(request, *, overlap=None):
    plan, holdout = heldout_fixture()
    training = plan["calibration_rows"]
    if overlap == "fit":
        training[0] = labeled("confirmation-1", "fit-one", 0.90, "pass")
    case_id = "confirmation-1" if overlap == "holdout" else holdout[0]["id"]
    holdout[0] = labeled(case_id, "test-one", 0.95, "pass")
    holdout[2]["prediction"]["score"] = 0.1
    _, fit_source = reviewed_cohort("fit-review", training)
    holdout_plan, holdout_source = reviewed_cohort("holdout-review", holdout)
    fit = fit_judge_from_reference_cohort(
        {
            **fit_source,
            "instrument": plan["instrument"],
            "policy": plan["policy"],
            "holdout": holdout_plan,
        }
    )
    qualification = qualify_judge_from_reference_cohort(
        {**holdout_source, "fit": fit, "fit_fingerprint": fit["fingerprint"]}
    )
    suite = prepare_pair_suite(
        {
            "schema": MIXED_SUITE_PLAN_SCHEMA,
            "target": request["plan"]["target"],
            "checks": {
                "human": {"kind": "heldout", "plan_fingerprint": fit["fingerprint"]}
            },
        }
    )
    request["plan"].update(
        schema=CALIBRATED_SOURCE_PLAN_SCHEMA,
        calibration_plan_fingerprint=suite["fingerprint"],
    )
    request["sources"]["calibration"] = {
        "plan": suite["plan"],
        "plan_fingerprint": suite["fingerprint"],
        "results": {
            "human": {
                "record": qualification,
                "fingerprint": qualification["fingerprint"],
            }
        },
    }


def attach_judge_archive_calibration(release, calibration):
    record = execute_judge_score_calibration(calibration)
    suite = prepare_pair_suite(
        {
            "schema": MIXED_SUITE_PLAN_SCHEMA,
            "target": release["plan"]["target"],
            "checks": {
                "rubric": {
                    "kind": JUDGE_SCORE_CHECK,
                    "plan_fingerprint": calibration["expected_plan_fingerprint"],
                }
            },
        }
    )
    release["plan"].update(
        schema=CALIBRATED_SOURCE_PLAN_SCHEMA,
        calibration_plan_fingerprint=suite["fingerprint"],
    )
    release["sources"]["calibration"] = {
        "plan": suite["plan"],
        "plan_fingerprint": suite["fingerprint"],
        "results": {
            "rubric": {
                "request": calibration,
                "record": record,
                "fingerprint": record["fingerprint"],
            }
        },
    }


def pin_judge_release_arm(release, side, archive):
    report = import_judge_scores(archive)
    release["plan"][side] = {
        "kind": JUDGE_SCORE_SOURCE,
        "run_id": side,
        "behavior_checksum": digest(side),
        "result_fingerprint": report["fingerprint"],
        "plan_fingerprint": report["plan_fingerprint"],
        "archive_sha256": digest(archive),
    }
    release["sources"][side] = {"report": report, "archive": archive}


def judge_release_request(*, critical=False, reuse_fixture_view=False):
    release = {
        "plan": {
            "schema": SOURCE_PLAN_SCHEMA,
            "target": "authority",
            "instrument_commit": "judge-git-revision",
            "instrument_checksum": digest("approved evaluator policy"),
            "absolute_threshold": 0,
            "maximum_regression": 100,
        },
        "sources": {},
    }
    original = judge_archive_fixture()
    for side in ("baseline", "candidate"):
        request = deepcopy(original["request"])
        entries = []
        for i, row in enumerate(request["cases"]):
            case = {
                **row["case"],
                "output": f"{side} action",
                "trace": [{"name": side}],
            }
            if reuse_fixture_view and side == "candidate":
                case["output"] = row["case"]["output"]
            case["row_id"] = "release-" + case["row_id"]
            pin = prepare_judge_case(
                {"schema": CASE_REQUEST_SCHEMA, "judge": request["judge"], "case": case}
            )["fingerprint"]
            row.update(case=case, expected_fingerprint=pin)
            entries.append(
                {
                    "row_id": case["row_id"],
                    "case_fingerprint": pin,
                    "response_id": f"{side}-{i}",
                    "output": "1"
                    if critical and side == "candidate" and i == 0
                    else "100",
                }
            )
        pin_judge_release_arm(release, side, admitted_archive(request, entries))
    return release


def repin_openai_arm(request, side, plan=None):
    source = request["sources"][side]
    plan = deepcopy(source["report"]["plan"]) if plan is None else plan
    report = import_openai_evals(
        {
            "archive": source["archive"],
            "plan": {**plan, "source_sha256": digest(source["archive"])},
        }
    )
    source["report"] = report
    request["plan"][side].update(
        plan_fingerprint=report["plan_fingerprint"],
        result_fingerprint=report["fingerprint"],
    )


def openai_request(*, critical_regression=False, mode="jsonl"):
    plan = {
        "schema": SOURCE_PLAN_SCHEMA,
        "target": "confirmations",
        "instrument_commit": "archived-judge-revision",
        "absolute_threshold": 0,
        "maximum_regression": 100,
    }
    request = {"plan": plan, "sources": {}}
    for side in ("baseline", "candidate"):
        imported = openai_fixture()
        archive = imported["archive"]
        run = archive["run"]
        run_id = f"evalrun_{side}"
        run.update(
            id=run_id,
            data_source={
                "type": mode,
                "source": {"type": "file_id", "id": f"file_{side}"},
            },
        )
        archive["evaluation"]["data_source_config"] = {
            "type": "custom",
            "item_schema": {"type": "object"},
        }
        for item in archive["output_items"]:
            item.update(id=f"{side}_{item['id']}", run_id=run_id)
            item["datasource_item"].update(
                expected_output="Private reference",
                golden_trace=[{"name": "approve"}],
                output=f"Private output {side}"
                if mode == "jsonl"
                else "Fixed archive reference",
            )
            item["sample"]["output"] = [{"content": f"Private sample {side}"}]
            if mode == "jsonl":
                item["datasource_item"].update(trace=[side], agent_chain_trace=[side])
        if side == "candidate":
            if critical_regression:
                item = archive["output_items"][0]
                item["results"][1].update(score=0, passed=False)
                item["status"] = "fail"
                run["result_counts"].update(passed=1, failed=1)
            archive["output_items"].reverse()
            imported["plan"]["rows"].reverse()
        plan[side] = {
            "kind": "openai-evals",
            "run_id": run_id,
            "behavior_checksum": digest(side),
            "observation_fields": ["output", "trace", "agent_chain_trace"]
            if mode == "jsonl"
            else [],
        }
        request["sources"][side] = {"archive": archive}
        repin_openai_arm(request, side, imported["plan"])
    plan["instrument_checksum"] = request["sources"]["baseline"]["report"]["source"][
        "instrument_sha256"
    ]
    return request


class ReleaseSourceTests(unittest.TestCase):
    def test_paired_statistics_distinguishes_equal_rates_with_different_denominators(
        self,
    ):
        small = compare_release_runs(
            paired_statistics_fixture([50] * 10, candidate_passes=9)
        )
        large = compare_release_runs(
            paired_statistics_fixture([50] * 1000, candidate_passes=900)
        )
        for result, count, passes in ((small, 10, 9), (large, 1000, 900)):
            stats = result["report"]["paired_statistics"]
            self.assertEqual(
                (stats["candidate_passes"], stats["paired_rows"]), (passes, count)
            )
            self.assertEqual(
                stats["mean_delta_bootstrap_interval"], {"lower": 0, "upper": 0}
            )
            self.assertTrue(verify_release_comparison(result)["verified"])
        self.assertEqual(
            small["report"]["reasons"], ["candidate_pass_rate_lower_bound_failed"]
        )
        self.assertEqual(large["decision"], "pass")

    def test_paired_delta_and_exact_verdict_test_use_the_same_pairs(self):
        plan = paired_statistics_fixture([20] * 5 + [80] * 5, candidate_passes=5)
        plan["paired_statistics"]["minimum_candidate_pass_rate_lower_bound"] = 0
        comparison = compare_release_runs(plan)
        scored = comparison["report"]["paired_statistics"]
        self.assertEqual(scored["mean_paired_score_delta"], 0)
        self.assertLess(scored["mean_delta_bootstrap_interval"]["lower"], -5)
        self.assertGreater(scored["mean_delta_bootstrap_interval"]["upper"], 5)
        self.assertEqual(
            comparison["report"]["reasons"], ["paired_mean_delta_lower_bound_failed"]
        )
        plan["candidate"]["rows"].reverse()
        self.assertEqual(compare_release_runs(plan), comparison)

        improved = paired_statistics_fixture(
            [80] * 8, candidate_passes=8, baseline_passes=0
        )
        test = compare_release_runs(improved)["report"]["paired_statistics"]
        self.assertEqual(
            (test["discordant_rows"], test["mcnemar_exact_p_value"]), (8, 0.0078125)
        )

    def test_private_row_rekeying_cannot_change_paired_uncertainty_or_decision(self):
        plan = paired_statistics_fixture(
            [0, 5, 16, 41, 50, 53, 60, 61, 62, 67, 68, 80, 95, 99],
            candidate_passes=14,
        )
        plan["paired_statistics"]["minimum_mean_delta_lower_bound"] = -11.5
        comparison = compare_release_runs(plan)
        self.assertEqual(comparison["decision"], "pass")
        for side in ("baseline", "candidate"):
            aliases = [
                f"private-{index:02}"
                for index in reversed(range(len(plan[side]["rows"])))
            ]
            plan[side]["executed_row_ids"] = aliases
            for row, alias in zip(plan[side]["rows"], aliases, strict=True):
                row["row_id"] = alias
        rekeyed = compare_release_runs(plan)
        self.assertEqual(rekeyed["decision"], "pass")
        self.assertEqual(rekeyed["report"], comparison["report"])
        self.assertNotEqual(rekeyed["fingerprint"], comparison["fingerprint"])

    def test_source_replay_keeps_minimum_sample_and_requires_complete_manifest(self):
        request = native_request(critical_regression=False)
        policy = paired_statistics_fixture([50] * 10, candidate_passes=9)[
            "paired_statistics"
        ]
        policy["minimum_pairs"] = 20
        policy["expected_pairs"] = compare_release_sources(request)["comparison"][
            "report"
        ]["paired_rows"]
        request["plan"]["paired_statistics"] = policy
        source = compare_release_sources(request)
        report = source["comparison"]["report"]
        self.assertEqual(report["reasons"], ["insufficient_paired_samples"])
        self.assertIsNone(report["paired_statistics"]["mean_delta_bootstrap_interval"])
        self.assertTrue(
            verify_release_sources(verify_request(request, source))["verified"]
        )
        tampered = deepcopy(source)
        tampered["comparison"]["report"]["paired_statistics"]["paired_rows"] = 20
        with self.assertRaisesRegex(
            ArtifactError, "release_source_comparison_replay_mismatch"
        ):
            verify_release_sources(verify_request(request, tampered))

        plan = deepcopy(source["comparison"]["plan"])
        plan["candidate"]["executed_row_ids"].pop()
        plan["candidate"]["rows"].pop()
        with self.assertRaisesRegex(ArtifactError, "release_rows_not_comparable"):
            compare_release_runs(plan)
        plan = deepcopy(source["comparison"]["plan"])
        plan["paired_statistics"]["minimum_pairs"] = True
        with self.assertRaisesRegex(
            ArtifactError, "invalid_release_statistical_sample_size"
        ):
            compare_release_runs(plan)

    def test_paired_statistics_never_treats_symmetric_omissions_as_a_complete_sample(
        self,
    ):
        plan = paired_statistics_fixture([50] * 100, candidate_passes=90)
        for side in ("baseline", "candidate"):
            plan[side]["executed_row_ids"].pop()
            plan[side]["rows"].pop()
        failed = compare_release_runs(plan)
        report = failed["report"]
        stats = report["paired_statistics"]
        self.assertEqual(report["reasons"], ["paired_sample_size_mismatch"])
        self.assertEqual(
            (stats["expected_pairs"], stats["paired_rows"], stats["missing_pairs"]),
            (100, 99, 1),
        )
        self.assertIsNone(stats["candidate_pass_rate_lower_bound"])
        self.assertIsNone(stats["mean_delta_bootstrap_interval"])

    def test_projected_release_can_pin_a_statistics_only_policy(self):
        comparison = paired_statistics_fixture([50] * 10, candidate_passes=9)
        projected = prepare_projected_release_sources({"comparison_plan": comparison})
        request = {key: projected[key] for key in ("plan", "sources")}
        report = compare_release_sources(request)
        self.assertEqual(report["decision"], "fail")
        self.assertEqual(report["plan_fingerprint"], projected["plan_fingerprint"])
        self.assertTrue(
            verify_release_sources(verify_request(request, report))["verified"]
        )

    def test_judge_scores_compare_distinct_observations_on_frozen_inputs(self):
        for critical in (False, True):
            with self.subTest(critical=critical):
                request = judge_release_request(critical=critical)
                record = compare_release_sources(request)
                self.assertEqual(record["decision"], "fail" if critical else "pass")
                self.assertEqual(
                    record["comparison"]["report"]["critical_regressions"],
                    int(critical),
                )
                self.assertNotIn(b"private context", encode_artifact(record))
                self.assertTrue(
                    verify_release_sources(verify_request(request, record))["verified"]
                )
                plan = request["plan"]
                pin = plan["baseline"]
                projected = project_release_run(
                    {
                        "schema": JUDGE_SCORE_PROJECTION_SCHEMA,
                        "target": plan["target"],
                        "origin": {
                            "run_id": pin["run_id"],
                            "behavior_checksum": pin["behavior_checksum"],
                            "instrument_commit": plan["instrument_commit"],
                            "instrument_checksum": plan["instrument_checksum"],
                        },
                        "source": {
                            **request["sources"]["baseline"],
                            "expected_fingerprint": pin["result_fingerprint"],
                            "expected_plan_fingerprint": pin["plan_fingerprint"],
                            "expected_archive_sha256": pin["archive_sha256"],
                        },
                    }
                )
                self.assertEqual(projected, record["comparison"]["plan"]["baseline"])

    def test_judge_scores_require_archive_pin_and_exact_static_protocol(self):
        request = judge_release_request()
        candidate = request["sources"]["candidate"]["archive"]
        candidate["request"]["cases"][0]["case"]["context"] = "outside judge view"
        with self.assertRaisesRegex(
            ArtifactError, "release_judge_score_archive_pin_mismatch"
        ):
            compare_release_sources(request)
        pin_judge_release_arm(request, "candidate", candidate)
        with self.assertRaisesRegex(
            ArtifactError, "release_instrument_or_protocol_mismatch"
        ):
            compare_release_sources(request)

        request = judge_release_request()
        candidate = request["sources"]["candidate"]["archive"]
        candidate["request"]["provider"]["configuration_sha256"] = "2" * 64
        pin_judge_release_arm(
            request,
            "candidate",
            admitted_archive(candidate["request"], candidate["observations"]),
        )
        with self.assertRaisesRegex(
            ArtifactError, "release_instrument_or_protocol_mismatch"
        ):
            compare_release_sources(request)

    def test_judge_scores_reject_a_response_reused_under_new_archive_or_case_id(self):
        request = judge_release_request()
        baseline = request["sources"]["baseline"]["archive"]
        candidate = request["sources"]["candidate"]["archive"]
        candidate["observations"][0]["response_id"] = baseline["observations"][1][
            "response_id"
        ]
        pin_judge_release_arm(request, "candidate", candidate)
        with self.assertRaisesRegex(
            ArtifactError, "release_judge_score_evidence_reused"
        ):
            compare_release_sources(request)

        request = judge_release_request()
        _, calibration = judge_calibration_fixture()
        attach_judge_archive_calibration(request, calibration)
        self.assertEqual(
            compare_release_sources(request)["calibration"]["decision"], "fail"
        )
        original = calibration["pairs"][0]["baseline"]["archive"]["observations"][0]
        candidate = request["sources"]["candidate"]["archive"]
        candidate["observations"][0]["response_id"] = original["response_id"]
        pin_judge_release_arm(request, "candidate", candidate)
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            compare_release_sources(request)

    def test_judge_score_release_rejects_relabelled_paired_calibration_evidence(self):
        _, calibration = judge_calibration_fixture()
        pair = calibration["pairs"][0]
        arm = pair["baseline"]
        arm["archive"]["observations"][1]["output"] = "100"
        pair["baseline"] = collection(arm["id"], arm["archive"])

        for overlap in (False, True):
            with self.subTest(overlap=overlap):
                release = judge_release_request(reuse_fixture_view=overlap)
                ungated = compare_release_sources(release)
                exclusions = release_calibration_exclusions(ungated, release["sources"])
                attach_judge_archive_calibration(release, calibration)
                suite = release["sources"]["calibration"]
                observed = {}
                self.assertEqual(
                    check_pair_suite(suite, observe_cohort=observed.__setitem__)[
                        "decision"
                    ],
                    "pass",
                )
                cohort = observed["rubric"]
                self.assertTrue(exclusions.case_ids.isdisjoint(cohort.case_ids))
                self.assertTrue(
                    exclusions.source_fingerprints.isdisjoint(
                        cohort.source_fingerprints
                    )
                )
                self.assertEqual(
                    bool(
                        exclusions.evidence_fingerprints & cohort.evidence_fingerprints
                    ),
                    overlap,
                )
                if overlap:
                    with self.assertRaisesRegex(
                        ArtifactError, "calibration_release_cohort_overlap"
                    ):
                        compare_release_sources(release)
                else:
                    self.assertEqual(
                        compare_release_sources(release)["decision"], "pass"
                    )

    def test_judge_score_archives_gate_behavior_and_replay(self):
        for state in ("pass", "fail", "inconclusive"):
            with self.subTest(state=state):
                _, calibration = judge_calibration_fixture()
                pair = calibration["pairs"][0]
                if state == "pass":
                    baseline = pair["baseline"]
                    baseline["archive"]["observations"][1]["output"] = "100"
                    pair["baseline"] = collection(baseline["id"], baseline["archive"])
                if state == "inconclusive":
                    candidate = pair["candidate"]
                    candidate["archive"]["observations"][0]["output"] = {
                        "type": "refusal"
                    }
                    pair["candidate"] = collection(
                        candidate["id"], candidate["archive"]
                    )
                request = native_request(critical_regression=False)
                attach_judge_archive_calibration(request, calibration)
                record = compare_release_sources(request)
                self.assertEqual(record["comparison"]["decision"], "pass")
                self.assertEqual(record["calibration"]["decision"], state)
                self.assertEqual(
                    record["decision"], "pass" if state == "pass" else "fail"
                )
                self.assertTrue(
                    verify_release_sources(verify_request(request, record))["verified"]
                )

    def test_judge_archive_release_validates_original_observations_and_plan_pin(self):
        _, calibration = judge_calibration_fixture()
        request = native_request(critical_regression=False)
        attach_judge_archive_calibration(request, calibration)
        tampered = deepcopy(request)
        result = tampered["sources"]["calibration"]["results"]["rubric"]
        result["request"]["pairs"][0]["baseline"]["archive"]["observations"][0][
            "output"
        ] = "30"
        with self.assertRaisesRegex(ArtifactError, "judge_score_report_pin_mismatch"):
            compare_release_sources(tampered)

        suite = request["sources"]["calibration"]
        suite["plan"]["checks"]["rubric"]["plan_fingerprint"] = digest("other check")
        suite["plan_fingerprint"] = prepare_pair_suite(suite["plan"])["fingerprint"]
        request["plan"]["calibration_plan_fingerprint"] = suite["plan_fingerprint"]
        with self.assertRaisesRegex(
            ArtifactError, "calibration_suite_judge_score_plan_pin_mismatch"
        ):
            compare_release_sources(request)

    def test_judge_archive_calibration_excludes_rows_and_original_source_identities(
        self,
    ):
        _, calibration = judge_calibration_fixture()
        arm = calibration["pairs"][0]["baseline"]
        request = native_request(critical_regression=False)
        behavior = compare_release_sources(request)["comparison"]["plan"]
        attach_judge_archive_calibration(request, calibration)
        suite = request["sources"]["calibration"]
        for match in ("row", "report", "observations", "archive"):
            with self.subTest(match=match):
                plan = deepcopy(behavior)
                if match == "row":
                    for side in ("baseline", "candidate"):
                        previous = plan[side]["rows"][0]["row_id"]
                        plan[side]["rows"][0]["row_id"] = "one"
                        index = plan[side]["executed_row_ids"].index(previous)
                        plan[side]["executed_row_ids"][index] = "one"
                else:
                    plan["baseline"]["result_checksum"] = {
                        "report": arm["expected_fingerprint"],
                        "observations": arm["report"]["source_sha256"],
                        "archive": digest(arm["archive"]),
                    }[match]
                projection = prepare_projected_release_sources(
                    {
                        "comparison_plan": plan,
                        "calibration_plan_fingerprint": suite["plan_fingerprint"],
                    }
                )
                with self.assertRaisesRegex(
                    ArtifactError, "calibration_release_cohort_overlap"
                ):
                    compare_release_sources(
                        {
                            "plan": projection["plan"],
                            "sources": {**projection["sources"], "calibration": suite},
                        }
                    )

    def test_authorized_projections_bind_behavior_results_and_calibration(self):
        native = calibrated_request()
        authorized = compare_release_sources(native)["comparison"]["plan"]
        prepared = prepare_projected_release_sources(
            {
                "comparison_plan": authorized,
                "calibration_plan_fingerprint": native["plan"][
                    "calibration_plan_fingerprint"
                ],
            }
        )
        request = {
            "plan": prepared["plan"],
            "sources": {
                **prepared["sources"],
                "calibration": native["sources"]["calibration"],
            },
        }
        result = compare_release_sources(request)
        self.assertEqual(result["decision"], "pass")
        self.assertEqual(result["comparison"]["plan"], authorized)
        self.assertEqual(result["plan_fingerprint"], prepared["plan_fingerprint"])
        self.assertTrue(
            verify_release_sources(verify_request(request, result))["verified"]
        )

        missing = {**request, "sources": {**request["sources"], "calibration": None}}
        self.assertEqual(compare_release_sources(missing)["decision"], "fail")
        tampered = deepcopy(request)
        tampered["sources"]["candidate"]["rows"][0]["score"] = 0
        with self.assertRaisesRegex(ArtifactError, "release_projection_pin_mismatch"):
            compare_release_sources(tampered)
        altered = deepcopy(request)
        altered["plan"]["candidate"]["result_fingerprint"] = digest(
            "other authorized result"
        )
        with self.assertRaisesRegex(ArtifactError, "release_projection_pin_mismatch"):
            compare_release_sources(altered)

    def test_calibrated_release_requires_pass_for_behavior_and_every_judge_check(self):
        request = calibrated_request()
        record = compare_release_sources(request)
        self.assertEqual(record["schema"], CALIBRATED_SOURCE_RECORD_SCHEMA)
        self.assertEqual(record["decision"], "pass")
        self.assertEqual(record["calibration"]["decision"], "pass")
        self.assertEqual(
            verify_release_sources(verify_request(request, record))["decision"], "pass"
        )

        failed = execute_pair_protocol(
            paired_fixture("stability", 5, [((80, 80), (100, 100))])
        )
        calibration = request["sources"]["calibration"]
        for source, state in (
            (None, "missing"),
            ({**calibration, "results": {}}, "inconclusive"),
            (
                {
                    **calibration,
                    "results": {
                        "quality": {
                            "record": failed,
                            "fingerprint": failed["fingerprint"],
                        }
                    },
                },
                "fail",
            ),
        ):
            with self.subTest(calibration=state):
                blocked = {
                    **request,
                    "sources": {**request["sources"], "calibration": source},
                }
                report = compare_release_sources(blocked)
                self.assertEqual(report["comparison"]["decision"], "pass")
                self.assertEqual(report["calibration"]["decision"], state)
                self.assertEqual(report["decision"], "fail")
                self.assertTrue(
                    verify_release_sources(verify_request(blocked, report))["verified"]
                )

        report = compare_release_sources(calibrated_request(critical_regression=True))
        self.assertEqual(report["calibration"]["decision"], "pass")
        self.assertEqual(report["decision"], "fail")

    def test_calibrated_release_rejects_substituted_pins_targets_and_receipts(self):
        request = calibrated_request()
        record = compare_release_sources(request)
        replay = verify_request(request, record)
        swapped = deepcopy(request)
        swapped["sources"]["calibration"]["plan_fingerprint"] = digest(
            "different suite"
        )
        with self.assertRaisesRegex(
            ArtifactError, "release_calibration_plan_pin_mismatch"
        ):
            compare_release_sources(swapped)
        swapped = deepcopy(request)
        wrong_suite = swapped["sources"]["calibration"]
        sealed = prepare_pair_suite(
            {**wrong_suite["plan"], "target": "different-target"}
        )
        swapped["plan"]["calibration_plan_fingerprint"] = sealed["fingerprint"]
        wrong_suite.update(plan=sealed["plan"], plan_fingerprint=sealed["fingerprint"])
        with self.assertRaisesRegex(
            ArtifactError, "release_calibration_target_mismatch"
        ):
            compare_release_sources(swapped)
        edited = deepcopy(replay)
        edited["sources"]["calibration"]["results"]["quality"]["record"]["decision"] = (
            "fail"
        )
        with self.assertRaisesRegex(
            ArtifactError, "paired_calibration_replay_mismatch"
        ):
            verify_release_sources(edited)
        edited = deepcopy(replay)
        edited["record"]["calibration"]["report_fingerprint"] = digest(
            "forged suite report"
        )
        with self.assertRaisesRegex(
            ArtifactError, "release_source_comparison_replay_mismatch"
        ):
            verify_release_sources(edited)

    def test_calibrated_release_rejects_paired_cohort_or_source_reuse(self):
        request = calibrated_request()
        good = compare_release_sources(request)
        self.assertEqual(good["decision"], "pass")
        reused = deepcopy(request)
        reused["sources"]["calibration"] = replace_pair_source(
            request["sources"]["calibration"],
            request["sources"]["baseline"]["fingerprint"],
        )
        self.assertEqual(
            check_pair_suite(reused["sources"]["calibration"])["decision"], "pass"
        )
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            compare_release_sources(reused)
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            verify_release_sources(verify_request(reused, good))

        calibration = request["sources"]["calibration"]
        inputs = calibration["results"]["quality"]["record"]["input"]
        cohort = inputs["protocol"]["rows"]
        cohort["confirmation-1"] = cohort.pop("r1")
        for run in inputs["pairs"][0].values():
            run["rows"]["confirmation-1"] = run["rows"].pop("r1")
        pin = prepare_pair_protocol(inputs["protocol"])["fingerprint"]
        inputs["protocol_fingerprint"] = pin
        suite = prepare_pair_suite(
            {**calibration["plan"], "protocols": {"quality": pin}}
        )
        calibration.update(plan=suite["plan"], plan_fingerprint=suite["fingerprint"])
        request["plan"]["calibration_plan_fingerprint"] = suite["fingerprint"]
        record = execute_pair_protocol(inputs)
        calibration["results"]["quality"] = {
            "record": record,
            "fingerprint": record["fingerprint"],
        }
        self.assertEqual(check_pair_suite(calibration)["decision"], "pass")
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            compare_release_sources(request)

    def test_cohort_qualification_requires_disjoint_fit_holdout_and_release_rows(self):
        for overlap in (None, "fit", "holdout"):
            with self.subTest(overlap=overlap):
                request = native_request(critical_regression=False)
                attach_heldout_release_calibration(request, overlap=overlap)
                calibration = check_pair_suite(request["sources"]["calibration"])
                self.assertEqual(calibration["decision"], "pass")
                if overlap is not None:
                    with self.assertRaisesRegex(
                        ArtifactError, "calibration_release_cohort_overlap"
                    ):
                        compare_release_sources(request)
                    continue
                report = compare_release_sources(request)
                self.assertEqual(report["decision"], "pass")
                self.assertTrue(
                    verify_release_sources(verify_request(request, report))["verified"]
                )

    def test_replays_both_native_sources_against_independent_pins(self):
        request = native_request()
        result = compare_release_sources(request)
        comparison = result["comparison"]["report"]
        self.assertEqual(comparison["paired_rows"], 2)
        self.assertEqual(comparison["critical_regressions"], 1)
        self.assertIn("critical_row_regression", comparison["reasons"])
        self.assertEqual(result["decision"], "fail")
        self.assertNotIn(b"Arrival confirmed", encode_artifact(result))
        replay = verify_request(request, result)
        self.assertEqual(
            verify_release_sources(replay)["fingerprint"], result["fingerprint"]
        )

        substituted = deepcopy(request)
        substituted["sources"]["candidate"] = request["sources"]["baseline"]
        with self.assertRaisesRegex(
            ArtifactError, "release_source_result_pin_mismatch"
        ):
            compare_release_sources(substituted)
        changed = deepcopy(replay)
        changed["sources"]["candidate"]["plan"]["rows"][0]["input"] = "altered input"
        with self.assertRaisesRegex(ArtifactError, "record_replay_mismatch"):
            verify_release_sources(changed)
        changed = deepcopy(replay)
        changed["record"]["comparison"]["report"]["critical_regressions"] = 0
        del changed["record"]["fingerprint"]
        changed["record"]["fingerprint"] = digest(changed["record"])
        with self.assertRaisesRegex(
            ArtifactError, "release_source_comparison_replay_mismatch"
        ):
            verify_release_sources(changed)
        different_plan = {**request["plan"], "absolute_threshold": 1}
        changed = compare_release_sources({**request, "plan": different_plan})
        with self.assertRaisesRegex(ArtifactError, "release_source_plan_pin_mismatch"):
            verify_release_sources(verify_request(request, changed))

        incomplete = execute_plan(json.loads(BATCHED_PLAN.read_bytes()))
        substituted["plan"]["candidate"]["result_fingerprint"] = incomplete[
            "fingerprint"
        ]
        substituted["sources"]["candidate"] = incomplete
        with self.assertRaisesRegex(ArtifactError, "release_run_stopped_by_policy"):
            compare_release_sources(substituted)

        completed = native_request()
        for side, original in completed["sources"].items():
            batched = execute_plan(
                {
                    **original["plan"],
                    "schema": BATCHED_PLAN_SCHEMA,
                    "stop_policy": {"batch_size": 1, "math_early_stop": False},
                }
            )
            self.assertEqual(batched["unexecuted_row_ids"], [])
            completed["sources"][side] = batched
            completed["plan"][side]["result_fingerprint"] = batched["fingerprint"]
        result = compare_release_sources(completed)
        self.assertEqual(result["comparison"]["report"]["critical_regressions"], 1)
        self.assertTrue(
            verify_release_sources(verify_request(completed, result))["verified"]
        )

    def test_promptfoo_source_replay_preserves_the_archived_release_verdict(self):
        archive = (
            PACKAGE.parents[1] / "docs/results/2026/11-21/promptfoo-release-comparison"
        )
        previous = json.loads((archive / "comparison.json").read_bytes())
        legacy_plan = previous["plan"]
        baseline = legacy_plan["baseline"]
        plan = {
            "schema": SOURCE_PLAN_SCHEMA,
            "target": baseline["target"],
            "instrument_commit": baseline["instrument_commit"],
            "instrument_checksum": baseline["instrument_checksum"],
            **{
                field: legacy_plan[field]
                for field in ("absolute_threshold", "maximum_regression")
            },
        }
        sources = {}
        for side in ("baseline", "candidate"):
            folder = archive / side
            report = json.loads((folder / "import-report.json").read_bytes())
            sources[side] = {
                "report": report,
                "export": json.loads((folder / "promptfoo-export.json").read_bytes()),
            }
            plan[side] = {
                "kind": "promptfoo",
                "result_fingerprint": report["fingerprint"],
                "plan_fingerprint": report["plan_fingerprint"],
                **{
                    field: legacy_plan[side][field]
                    for field in ("run_id", "behavior_checksum")
                },
            }
        request = {"plan": plan, "sources": sources}
        record = compare_release_sources(request)
        self.assertEqual(
            encode_artifact(record["comparison"]), encode_artifact(previous)
        )
        self.assertTrue(
            verify_release_sources(verify_request(request, record))["verified"]
        )
        calibration = calibrated_request()["sources"]["calibration"]
        sealed = prepare_pair_suite({**calibration["plan"], "target": plan["target"]})
        calibration.update(plan=sealed["plan"], plan_fingerprint=sealed["fingerprint"])
        plan.update(
            schema=CALIBRATED_SOURCE_PLAN_SCHEMA,
            calibration_plan_fingerprint=sealed["fingerprint"],
        )
        sources["calibration"] = calibration
        self.assertEqual(
            compare_release_sources(request)["calibration"]["decision"], "pass"
        )
        sources["calibration"] = replace_pair_source(
            calibration, sources["baseline"]["report"]["plan"]["source_sha256"]
        )
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            compare_release_sources(request)
        plan["candidate"]["plan_fingerprint"] = digest("unapproved plan")
        with self.assertRaisesRegex(ArtifactError, "promptfoo_expected_plan_mismatch"):
            compare_release_sources(request)

    def test_openai_archive_compares_the_pinned_cohort_and_reports_critical_flips(self):
        passing = openai_request()
        record = compare_release_sources(passing)
        self.assertEqual(record["decision"], "pass")
        self.assertEqual(record["comparison"]["report"]["paired_rows"], 2)
        self.assertNotIn(b"Private", encode_artifact(record))
        self.assertEqual(
            verify_release_sources(verify_request(passing, record))["fingerprint"],
            record["fingerprint"],
        )

        regression = openai_request(critical_regression=True)
        record = compare_release_sources(regression)
        self.assertEqual(record["decision"], "fail")
        self.assertEqual(record["comparison"]["report"]["critical_regressions"], 1)
        self.assertIn(
            "critical_row_regression", record["comparison"]["report"]["reasons"]
        )
        edited = verify_request(regression, deepcopy(record))
        edited["record"]["decision"] = "pass"
        edited["record"].pop("fingerprint")
        edited["record"]["fingerprint"] = digest(edited["record"])
        with self.assertRaisesRegex(
            ArtifactError, "release_source_comparison_replay_mismatch"
        ):
            verify_release_sources(edited)

    def test_openai_archive_rejects_changed_case_evidence_scoring_or_instrument(self):
        for field in ("input", "expected_output", "golden_trace", "metadata"):
            with self.subTest(field=field):
                request = openai_request()
                item = request["sources"]["candidate"]["archive"]["output_items"][0][
                    "datasource_item"
                ]
                if field == "metadata":
                    item[field]["cohort_tag"] = "different"
                else:
                    item[field] = "different"
                repin_openai_arm(request, "candidate")
                with self.assertRaisesRegex(
                    ArtifactError, "release_instrument_or_protocol_mismatch"
                ):
                    compare_release_sources(request)
        request = openai_request()
        source = request["sources"]["candidate"]
        plan = deepcopy(source["report"]["plan"])
        plan["evaluators"][0]["threshold"] = 75
        repin_openai_arm(request, "candidate", plan)
        with self.assertRaisesRegex(
            ArtifactError, "release_instrument_or_protocol_mismatch"
        ):
            compare_release_sources(request)

        for key, edit in (
            (
                "instrument_pin_mismatch",
                lambda archive: archive["evaluation"]["testing_criteria"][0].update(
                    model="another-rubric-model"
                ),
            ),
            (
                "release_instrument_or_protocol_mismatch",
                lambda archive: archive["evaluation"]["data_source_config"].update(
                    item_schema={}
                ),
            ),
        ):
            with self.subTest(key=key):
                request = openai_request()
                edit(request["sources"]["candidate"]["archive"])
                repin_openai_arm(request, "candidate")
                with self.assertRaisesRegex(ArtifactError, key):
                    compare_release_sources(request)

    def test_openai_archive_only_excludes_declared_jsonl_observations(self):
        request = openai_request()
        request["plan"]["candidate"]["observation_fields"] = ["output"]
        with self.assertRaisesRegex(
            ArtifactError, "release_instrument_or_protocol_mismatch"
        ):
            compare_release_sources(request)
        request["plan"]["candidate"]["observation_fields"] = [
            "output",
            "expected_output",
        ]
        with self.assertRaisesRegex(ArtifactError, "invalid_observation_fields"):
            compare_release_sources(request)

        generated = openai_request(mode="responses")
        self.assertEqual(compare_release_sources(generated)["decision"], "pass")
        generated["plan"]["candidate"]["observation_fields"] = ["output"]
        with self.assertRaisesRegex(ArtifactError, "invalid_observation_fields"):
            compare_release_sources(generated)
        generated["plan"]["candidate"]["observation_fields"] = []
        archive = generated["sources"]["candidate"]["archive"]
        archive["output_items"][0]["datasource_item"]["output"] = "changed reference"
        repin_openai_arm(generated, "candidate")
        with self.assertRaisesRegex(
            ArtifactError, "release_instrument_or_protocol_mismatch"
        ):
            compare_release_sources(generated)

        request = openai_request()
        source = request["sources"]["candidate"]
        archive = source["archive"]
        plan = deepcopy(source["report"]["plan"])
        plan["row_id_path"] = "output.row_id"
        for item in archive["output_items"]:
            item["datasource_item"]["output"] = {
                "row_id": item["datasource_item"]["metadata"]["row_id"]
            }
        repin_openai_arm(request, "candidate", plan)
        with self.assertRaisesRegex(ArtifactError, "row_identity_is_observation"):
            compare_release_sources(request)

    def test_openai_archive_requires_a_bound_run_and_complete_usable_evidence(self):
        request = openai_request()
        request["plan"]["candidate"]["run_id"] = "evalrun_other"
        with self.assertRaisesRegex(
            ArtifactError, "openai_evals_release_run_identity_mismatch"
        ):
            compare_release_sources(request)
        request = openai_request()
        request["sources"]["candidate"] = request["sources"]["baseline"]
        with self.assertRaisesRegex(
            ArtifactError, "release_source_result_pin_mismatch"
        ):
            compare_release_sources(request)

        for error, edit in (
            (
                "requires_data_source_type",
                lambda archive: archive["run"].pop("data_source"),
            ),
            (
                "requires_case_input",
                lambda archive: archive["output_items"][0]["datasource_item"].pop(
                    "input"
                ),
            ),
            (
                "release_run_has_unusable_evidence",
                lambda archive: archive["output_items"][0]["results"][0].update(
                    error={"code": "fixture"}
                ),
            ),
        ):
            with self.subTest(error=error):
                request = openai_request()
                edit(request["sources"]["candidate"]["archive"])
                repin_openai_arm(request, "candidate")
                with self.assertRaisesRegex(ArtifactError, error):
                    compare_release_sources(request)

    def test_calibrated_openai_archive_reuses_the_existing_release_gate(self):
        request = openai_request()
        calibration = calibrated_request()
        request["plan"].update(
            schema=CALIBRATED_SOURCE_PLAN_SCHEMA,
            calibration_plan_fingerprint=calibration["plan"][
                "calibration_plan_fingerprint"
            ],
        )
        request["sources"]["calibration"] = None
        blocked = compare_release_sources(request)
        self.assertEqual(blocked["comparison"]["decision"], "pass")
        self.assertEqual(blocked["decision"], "fail")
        self.assertEqual(blocked["calibration"]["decision"], "missing")
        request["sources"]["calibration"] = calibration["sources"]["calibration"]
        approved = compare_release_sources(request)
        self.assertEqual(approved["decision"], "pass")
        self.assertTrue(
            verify_release_sources(verify_request(request, approved))["verified"]
        )
        original_archive = request["sources"]["candidate"]["report"]["plan"][
            "source_sha256"
        ]
        request["sources"]["calibration"] = replace_pair_source(
            request["sources"]["calibration"], original_archive
        )
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            compare_release_sources(request)

    def test_cli_and_authenticated_worker_replay_the_same_source_receipt(self):
        request = calibrated_request()
        request["sources"]["calibration"] = None
        record = compare_release_sources(request)
        verification = verify_request(request, record)
        executable = PACKAGE.parents[1] / "apps/cli/bin/open-evals.mjs"
        command = [sys.executable, "-P", "-B", "-m", "open_evals_engine"]
        if shutil.which("node") and executable.is_file():
            command = ["node", str(executable), "engine"]

        def cli(name, value, status=0):
            result = subprocess.run(
                [*command, name, "-"],
                input=encode_artifact(value),
                capture_output=True,
                timeout=20,
                env={**os.environ, "OPEN_EVALS_PYTHON": sys.executable},
            )
            self.assertEqual(result.returncode, status, result.stderr)
            return result.stdout

        compared = cli("release-source-compare", request, 3)
        verified = cli("release-source-verify", verification)
        self.assertEqual(compared, encode_artifact(record) + b"\n")
        with make_server(
            "127.0.0.1", 0, create_app(TOKEN), handler_class=QuietHandler
        ) as server:
            thread = Thread(target=server.serve_forever)
            thread.start()
            try:

                def post(action, value, token=TOKEN):
                    http = Request(
                        f"http://127.0.0.1:{server.server_port}/v1/release/{action}",
                        data=encode_artifact(value),
                        headers={
                            "Content-Type": "application/json",
                            "Authorization": f"Bearer {token}",
                        },
                    )
                    with urlopen(http, timeout=20) as response:
                        self.assertEqual(response.headers["Cache-Control"], "no-store")
                        return response.read()

                self.assertEqual(post("sources/compare", request), compared)
                self.assertEqual(post("sources/verify", verification), verified)
                reused = calibrated_request()
                reused["sources"]["calibration"] = replace_pair_source(
                    reused["sources"]["calibration"],
                    reused["sources"]["candidate"]["fingerprint"],
                )
                self.assertEqual(cli("release-source-compare", reused, 2), b"")
                with self.assertRaises(HTTPError) as overlapping:
                    post("sources/compare", reused)
                self.assertEqual(overlapping.exception.code, 422)
                overlapping.exception.close()
                projected_plan = {
                    "comparison_plan": record["comparison"]["plan"],
                    "calibration_plan_fingerprint": request["plan"][
                        "calibration_plan_fingerprint"
                    ],
                }
                self.assertEqual(
                    post("sources/projected-plan", projected_plan),
                    cli("release-projected-plan", projected_plan),
                )
                with self.assertRaises(HTTPError) as unauthorized:
                    post("sources/compare", request, token="wrong-token")
                self.assertEqual(unauthorized.exception.code, 401)
                unauthorized.exception.close()
                verification["expected_plan_fingerprint"] = digest("wrong plan")
                with self.assertRaises(HTTPError) as invalid:
                    post("sources/verify", verification)
                self.assertEqual(invalid.exception.code, 422)
                invalid.exception.close()

                archive = openai_request(critical_regression=True)
                report = compare_release_sources(archive)
                replay = verify_request(archive, report)
                self.assertEqual(
                    post("sources/compare", archive),
                    cli("release-source-compare", archive, 3),
                )
                self.assertEqual(
                    post("sources/verify", replay), cli("release-source-verify", replay)
                )
                plan = archive["plan"]
                arm = plan["baseline"]
                projection = {
                    "schema": OPENAI_EVALS_PROJECTION_SCHEMA,
                    "target": plan["target"],
                    "origin": {
                        "run_id": arm["run_id"],
                        "behavior_checksum": arm["behavior_checksum"],
                        "instrument_commit": plan["instrument_commit"],
                        "instrument_checksum": plan["instrument_checksum"],
                    },
                    "source": {
                        **archive["sources"]["baseline"],
                        "expected_plan_fingerprint": arm["plan_fingerprint"],
                    },
                    "observation_fields": arm["observation_fields"],
                }
                expected = project_release_run(projection)
                self.assertEqual(expected, report["comparison"]["plan"]["baseline"])
                self.assertEqual(
                    post("project", projection), cli("release-project", projection)
                )
            finally:
                server.shutdown()
                thread.join()
