"""Rehearse narrowly scoped changes in judge evidence on a sealed cohort."""

import unittest
from copy import deepcopy

from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.calibration.judge_score_sources import (
    execute_judge_score_calibration,
    prepare_judge_score_calibration,
    verify_judge_score_calibration,
)
from open_evals_engine.calibration.paired import (
    MIXED_SUITE_PLAN_SCHEMA,
    CalibrationCohortExclusions,
    check_pair_suite,
    prepare_pair_suite,
)
from open_evals_engine.judge_prompt_artifact import (
    CASE_REQUEST_SCHEMA,
    compile_judge,
    prepare_judge_case,
)
from open_evals_engine.judge_scores import (
    prepare_judge_score_dispatch,
    prepare_judge_score_plan,
)

from test_judge_score_calibration import admitted_archive, collection
from test_judge_scores import archive_fixture

EXPOSURES = {
    "rubric_only": {},
    "reference_aware": {"expected": "private reference value"},
    "context_aware": {
        "context": "private context value",
        "metadata": {"source": "private context metadata"},
    },
    "trace_forensic": {
        "trace": [{"name": "private_trace_action"}],
        "history": [{"role": "user", "content": "private history"}],
    },
}
SCORES = {
    "rubric_only": (85, 100),
    "reference_aware": (90, 100),
    "context_aware": (85, 100),
    "trace_forensic": (85, 90),
}


def pin_request(draft):
    judge = draft["judge"]
    judge["expected_fingerprint"] = compile_judge(judge["request"])["fingerprint"]
    for row in draft["cases"]:
        case = prepare_judge_case(
            {"schema": CASE_REQUEST_SCHEMA, "judge": judge, "case": row["case"]}
        )
        row["expected_fingerprint"] = case["fingerprint"]
    return prepare_judge_score_plan(draft)


def view_fixture(*, decisions=False, refusal=False, max_delta=8, max_flips=25):
    original = archive_fixture()["request"]
    original["provider"]["id"] = "openai-agents"
    if decisions:
        original["provider"].update(
            id="openai-decisions", decisions={"minimum_confidence": 0.8}
        )
    draft = {
        "check": "evidence_view",
        "minimum_pairs": 2,
        "maximum_score_delta": max_delta,
        "maximum_verdict_flip_pct": max_flips,
        "views": {},
    }
    archives = {}
    for profile, extra in EXPOSURES.items():
        request = deepcopy(original)
        request["judge"]["request"]["judge_view"] = {"profile": profile}
        for row in request["cases"]:
            case = row["case"]
            row["case"] = {
                key: case[key] for key in ("row_id", "input", "output")
            } | extra
            row["case"]["input"] = f"Case {case['row_id']}. {case['input']}"
        sealed = pin_request(request)
        grades = []
        for row, score in zip(request["cases"], SCORES[profile], strict=True):
            output = str(score)
            if decisions:
                levels = sealed["plan"]["decisions_levels"]
                output = {
                    "type": "score",
                    "confidence": 0.97,
                    "score": next(
                        item["value"] for item in levels if item["score"] == score
                    ),
                    "probabilities": [
                        {
                            "value": level["value"],
                            "label": level["label"],
                            "probability": int(level["score"] == score),
                        }
                        for level in levels
                    ],
                }
                if (
                    refusal
                    and profile == "trace_forensic"
                    and row["case"]["row_id"] == "one"
                ):
                    output = {"type": "refusal"}
            grades.append(
                {
                    "row_id": row["case"]["row_id"],
                    "case_fingerprint": row["expected_fingerprint"],
                    "response_id": f"{profile}-{row['case']['row_id']}",
                    "output": output,
                }
            )
        draft["views"][profile] = {
            "id": f"approved-{profile}",
            "request": request,
            "expected_plan_fingerprint": sealed["plan_fingerprint"],
        }
        archives[profile] = collection(
            f"approved-{profile}", admitted_archive(request, grades)
        )
    sealed = prepare_judge_score_calibration(draft)
    return draft, {
        "plan": sealed["plan"],
        "expected_plan_fingerprint": sealed["fingerprint"],
        "views": archives,
    }


class JudgeViewSensitivityTests(unittest.TestCase):
    def test_only_the_approved_exposure_reaches_each_dispatch_and_replay(self):
        for decisions in (False, True):
            with self.subTest(decisions=decisions):
                draft, run = view_fixture(decisions=decisions)
                for profile, source in draft["views"].items():
                    dispatch = prepare_judge_score_dispatch(
                        {key: value for key, value in source.items() if key != "id"}
                    )
                    marker = {
                        "reference_aware": "private reference value",
                        "context_aware": "private context value",
                        "trace_forensic": "private_trace_action",
                    }
                    for view, word in marker.items():
                        self.assertEqual(
                            word in dispatch["jobs"][0]["input"], profile == view
                        )
                        self.assertNotIn(word, dispatch["instructions"])
                report = execute_judge_score_calibration(run)
                self.assertEqual(report["decision"], "fail")
                self.assertEqual(report["planned_pairs"], 2)
                comparisons = report["comparisons"]
                self.assertEqual(comparisons["context_aware"]["decision"], "pass")
                self.assertEqual(
                    comparisons["trace_forensic"]["maximum_absolute_score_delta"], 10
                )
                self.assertEqual(
                    comparisons["reference_aware"]["mean_score_delta"], 2.5
                )
                self.assertEqual(comparisons["reference_aware"]["verdict_flip_pct"], 50)
                self.assertEqual(
                    comparisons["reference_aware"]["reasons"],
                    ["maximum_verdict_flip_pct_exceeded"],
                )
                self.assertNotIn(b"private", encode_artifact(report))
                self.assertTrue(
                    verify_judge_score_calibration(
                        {
                            "request": run,
                            "record": report,
                            "expected_fingerprint": report["fingerprint"],
                        }
                    )["verified"]
                )

    def test_refusal_keeps_the_planned_denominator_and_blocks_the_study(self):
        _, run = view_fixture(decisions=True, refusal=True, max_delta=10, max_flips=50)
        report = execute_judge_score_calibration(run)
        trace = report["comparisons"]["trace_forensic"]
        self.assertEqual(trace["unavailable"], ["one"])
        self.assertEqual((trace["observed_pairs"], report["planned_pairs"]), (1, 2))
        self.assertEqual(report["decision"], "inconclusive")

    def test_rejects_changes_to_evidence_scope_common_rows_or_instrument(self):
        for field in (
            "output",
            "order",
            "provider",
            "rubric",
            "baseline_reference",
            "missing_trace",
        ):
            with self.subTest(field=field):
                draft, _ = view_fixture()
                side = (
                    "rubric_only" if field == "baseline_reference" else "trace_forensic"
                )
                source = draft["views"][side]
                request = source["request"]
                if field == "output":
                    request["cases"][0]["case"]["output"] = "changed output"
                elif field == "order":
                    request["cases"].reverse()
                elif field == "provider":
                    request["provider"]["configuration_sha256"] = "f" * 64
                elif field == "rubric":
                    request["judge"]["request"]["blocks"]["criterion"] = (
                        "changed criterion"
                    )
                elif field == "baseline_reference":
                    request["cases"][0]["case"]["expected"] = (
                        "reference retained out of scope"
                    )
                else:
                    request["cases"][0]["case"]["trace"] = []
                source["expected_plan_fingerprint"] = pin_request(request)[
                    "plan_fingerprint"
                ]
                with self.assertRaisesRegex(ArtifactError, "judge_view_sensitivity_"):
                    prepare_judge_score_calibration(draft)

    def test_plan_and_response_ids_bind_every_collection(self):
        _, run = view_fixture()
        altered = deepcopy(run)
        altered["views"]["trace_forensic"]["id"] = "new-slot"
        with self.assertRaisesRegex(
            ArtifactError, "judge_view_sensitivity_plan_changed"
        ):
            execute_judge_score_calibration(altered)
        reused = deepcopy(run)
        source = reused["views"]["trace_forensic"]["archive"]
        source["observations"][0]["response_id"] = "rubric_only-one"
        reused["views"]["trace_forensic"] = collection(
            "approved-trace_forensic", source
        )
        with self.assertRaisesRegex(
            ArtifactError, "judge_score_calibration_response_reused"
        ):
            execute_judge_score_calibration(reused)

    def test_passing_view_report_is_replayable_in_a_suite_with_exclusions(self):
        _, run = view_fixture(max_delta=10, max_flips=50)
        record = execute_judge_score_calibration(run)
        self.assertEqual(record["decision"], "pass")
        sealed = prepare_pair_suite(
            {
                "schema": MIXED_SUITE_PLAN_SCHEMA,
                "target": "support",
                "checks": {
                    "view-sensitivity": {
                        "kind": "judge-scores",
                        "plan_fingerprint": run["expected_plan_fingerprint"],
                    }
                },
            }
        )
        request = {
            "plan": sealed["plan"],
            "plan_fingerprint": sealed["fingerprint"],
            "results": {
                "view-sensitivity": {
                    "request": run,
                    "record": record,
                    "fingerprint": record["fingerprint"],
                }
            },
        }
        self.assertEqual(
            check_pair_suite(request, for_release=True)["decision"], "pass"
        )
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            check_pair_suite(
                request,
                for_release=True,
                excluded=CalibrationCohortExclusions(frozenset({"one"}), frozenset()),
            )
