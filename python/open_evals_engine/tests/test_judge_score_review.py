"""Exercise the blinded score-archive workflow with controlled reviews."""

import unittest
from copy import deepcopy

from open_evals_engine.artifacts import ArtifactError, _fingerprint, encode_artifact
from open_evals_engine.calibration.heldout import (
    collect_reference_cohort,
    fit_judge_from_reference_cohort,
    qualify_judge_from_reference_cohort,
    verify_judge_calibration,
)
from open_evals_engine.calibration.judge_score_review import (
    collect_judge_score_review_cases,
    judge_score_review_evidence,
    prepare_judge_score_review,
)
from open_evals_engine.calibration.paired import (
    MIXED_SUITE_PLAN_SCHEMA,
    CalibrationCohortExclusions,
    check_pair_suite,
    prepare_pair_suite,
)
from open_evals_engine.judge_prompt_artifact import (
    CASE_REQUEST_SCHEMA,
    prepare_judge_case,
)
from open_evals_engine.judge_scores import import_judge_scores, prepare_judge_score_plan
from test_heldout_calibration import fixture as threshold_fixture
from test_judge_score_calibration import admitted_archive
from test_judge_scores import archive_fixture


def cohort(split):
    source = archive_fixture()["request"]
    source["provider"] = {
        "id": "openai-decisions",
        "model": "gpt-6-luna",
        "configuration_sha256": "a" * 64,
        "decisions": {"minimum_confidence": 0.8},
    }
    for row in source["cases"]:
        case = row["case"]
        case["row_id"] = f"{split}-{case['row_id']}"
        case["input"] = f"Request {case['row_id']}"
        row["expected_fingerprint"] = prepare_judge_case(
            {
                "schema": CASE_REQUEST_SCHEMA,
                "judge": source["judge"],
                "case": case,
            }
        )["fingerprint"]
    plan = prepare_judge_score_plan(source)
    approval = {
        "request": source,
        "expected_plan_fingerprint": plan["plan_fingerprint"],
    }
    request = {
        "score_plan": approval,
        "cohort_id": split,
        "agreement_tolerance": 0.1,
        "groups": {row["row_id"]: split for row in plan["plan"]["rows"]},
    }
    reserved = prepare_judge_score_review(request)
    probe = {key: reserved[key] for key in ("plan", "plan_fingerprint")}
    reviews = {}
    for index, row in enumerate(reserved["plan"]["rows"]):
        reviews[row["id"]] = [
            {
                "id": f"{row['id']}-vote-{reviewer}",
                "reviewer": f"reviewer-{reviewer}",
                "role": "primary",
                "label": "pass" if index == 0 else "fail",
                "critical_failure": False,
                "evidence_sha256": row["evidence_sha256"],
                "score": 1 if index == 0 else 0,
            }
            for reviewer in (1, 2)
        ]
    collection = {**probe, "reviews": reviews}
    report = collect_reference_cohort(collection)
    reference = {
        "input": collection,
        "report": report,
        "expected_report_fingerprint": report["fingerprint"],
    }
    return request, reserved, plan, reference


def score_source(review, *, mode=None, response_id=None):
    approval, _, plan, _ = review
    rows = plan["plan"]["rows"]
    levels = plan["plan"]["decisions_levels"]
    observations = []
    for index, row in enumerate(rows):
        level_index = 6 if index == 0 or mode == "wrong" else 0
        output = {
            "type": "score",
            "score": level_index,
            "confidence": 0.6 if index == 1 and mode == "low" else 1,
            "probabilities": [
                {
                    "value": level["value"],
                    "label": level["label"],
                    "probability": int(level["value"] == level_index),
                }
                for level in levels
            ],
        }
        if index == 1 and mode == "refusal":
            output = {"type": "refusal"}
        observations.append(
            {
                "row_id": row["row_id"],
                "case_fingerprint": row["case_fingerprint"],
                "response_id": response_id
                if index == 1 and response_id
                else f"response-{row['row_id']}",
                "output": output,
            }
        )
    archive = admitted_archive(approval["score_plan"]["request"], observations)
    report = import_judge_scores(archive)
    return {
        "report": report,
        "archive": archive,
        "expected_fingerprint": report["fingerprint"],
        "expected_archive_sha256": _fingerprint(archive),
    }


class JudgeScoreReviewTests(unittest.TestCase):
    def setUp(self):
        self.train, self.test = cohort("fit"), cohort("holdout")
        self.reserved = {key: self.test[1][key] for key in ("plan", "plan_fingerprint")}
        policy = threshold_fixture()[0]["policy"]
        self.fit = fit_judge_from_reference_cohort(
            {
                "reference": self.train[3],
                "holdout": self.reserved,
                "cases": {"kind": "judge-scores", "source": score_source(self.train)},
                "instrument": self.train[1]["instrument"],
                "policy": {
                    **policy,
                    "agreement_tolerance": 0.1,
                    "minimum_labels_per_class": 1,
                },
            }
        )
        self.assertEqual(self.fit["decision"], "pass")

    def qualify(self, source):
        return qualify_judge_from_reference_cohort(
            {
                "reference": self.test[3],
                "cases": {"kind": "judge-scores", "source": source},
                "fit": self.fit,
                "fit_fingerprint": self.fit["fingerprint"],
            }
        )

    def test_blind_packet_uses_exact_grants_and_archive_reconstructs_cohort(self):
        packet = encode_artifact(self.test[1]["packet"])
        self.assertIn(b"Ask first", packet)
        for forbidden in (
            b"private context",
            b"private history",
            b"private metadata",
            b"request_approval",
            b"decision",
            b"observation",
            b"response-",
        ):
            self.assertNotIn(forbidden, packet)
        source = score_source(self.test)
        result = collect_judge_score_review_cases(
            {"source": source, "cohort": self.reserved}
        )
        self.assertEqual(
            [case["observation"]["score"] for case in result["cases"]], [1, 0]
        )
        self.assertEqual(result["instrument"], self.train[1]["instrument"])

        abroad = deepcopy(source)
        abroad["archive"]["request"]["cases"][0]["case"]["context"] = (
            "different hidden data"
        )
        with self.assertRaisesRegex(
            ArtifactError, "judge_score_review_archive_pin_mismatch"
        ):
            collect_judge_score_review_cases(
                {"source": abroad, "cohort": self.reserved}
            )
        with self.assertRaisesRegex(
            ArtifactError, "judge_score_review_groups_do_not_cover_plan"
        ):
            collect_judge_score_review_cases(
                {"source": score_source(self.train), "cohort": self.reserved}
            )

    def test_heldout_accuracy_and_abstention_are_distinct(self):
        for mode, expected in (
            (None, "pass"),
            ("wrong", "fail"),
            ("refusal", "inconclusive"),
            ("low", "inconclusive"),
        ):
            with self.subTest(mode=mode):
                qualification = self.qualify(score_source(self.test, mode=mode))
                self.assertEqual(qualification["decision"], expected)
                self.assertTrue(verify_judge_calibration(qualification)["verified"])
                if expected == "inconclusive":
                    prediction = qualification["holdout_rows"][1]["prediction"]
                    self.assertIsNone(prediction["score"])
                    self.assertTrue(prediction["request_id"])

    def test_refused_response_reuse_is_rejected_across_splits_and_release(self):
        with self.assertRaisesRegex(ArtifactError, "invalid_calibration_judge_receipt"):
            self.qualify(
                score_source(self.test, mode="refusal", response_id="response-fit-two")
            )
        report = self.qualify(score_source(self.test, mode="refusal"))
        suite = prepare_pair_suite(
            {
                "schema": MIXED_SUITE_PLAN_SCHEMA,
                "target": "authority",
                "checks": {
                    "accuracy": {
                        "kind": "heldout",
                        "plan_fingerprint": self.fit["fingerprint"],
                    }
                },
            }
        )
        request = {
            "plan": suite["plan"],
            "plan_fingerprint": suite["fingerprint"],
            "results": {
                "accuracy": {"record": report, "fingerprint": report["fingerprint"]},
            },
        }
        self.assertEqual(check_pair_suite(request)["decision"], "inconclusive")
        response_pin = report["holdout_rows"][1]["prediction"]["request_id"]
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            check_pair_suite(
                request,
                excluded=CalibrationCohortExclusions(
                    frozenset(), frozenset({response_pin})
                ),
            )

    def test_heldout_cohort_exposes_only_the_scoped_review_digest_for_comparison(self):
        source = score_source(self.test)
        report = self.qualify(source)
        suite = prepare_pair_suite(
            {
                "schema": MIXED_SUITE_PLAN_SCHEMA,
                "target": "authority",
                "checks": {
                    "accuracy": {
                        "kind": "heldout",
                        "plan_fingerprint": self.fit["fingerprint"],
                    }
                },
            }
        )
        request = {
            "plan": suite["plan"],
            "plan_fingerprint": suite["fingerprint"],
            "results": {
                "accuracy": {"record": report, "fingerprint": report["fingerprint"]},
            },
        }
        replay = deepcopy(source["archive"]["request"])
        row = replay["cases"][0]["case"]
        row.update(row_id="disguised-case", context="altered outside the granted view")
        view = judge_score_review_evidence(replay)["disguised-case"]
        evidence = _fingerprint(view)
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            check_pair_suite(
                request,
                excluded=CalibrationCohortExclusions(
                    frozenset(), frozenset(), frozenset({evidence})
                ),
            )
        row["input"] = "Different admitted case"
        distinct = _fingerprint(judge_score_review_evidence(replay)["disguised-case"])
        self.assertEqual(
            check_pair_suite(
                request,
                excluded=CalibrationCohortExclusions(
                    frozenset(), frozenset(), frozenset({distinct})
                ),
            )["decision"],
            "pass",
        )
