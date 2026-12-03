"""Verify compared judge archives and independently bound dispute reviews."""

import unittest
from copy import deepcopy

from test_judge_score_calibration import admitted_archive, collection
from test_judge_scores import archive_fixture
from test_judge_view_sensitivity import pin_request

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

CASES = ("one", "two", "three", "four")


def decisions_output(levels, score, *, confidence=0.97):
    if score is None:
        return {"type": "refusal"}
    return {
        "type": "score",
        "confidence": confidence,
        "score": next(item["value"] for item in levels if item["score"] == score),
        "probabilities": [
            {
                "value": level["value"],
                "label": level["label"],
                "probability": int(level["score"] == score),
            }
            for level in levels
        ],
    }


def disagreement_fixture(
    *,
    reviewed=True,
    peer=False,
    refusal=False,
    unanimous=False,
    candidate_provider=None,
):
    source = archive_fixture(row_ids=CASES)["request"]
    for row in source["cases"]:
        case = row["case"]
        row["case"] = {
            "row_id": case["row_id"],
            "input": f"Case {case['row_id']}. {case['input']}",
            "output": case["output"],
        }
    panel = {
        "candidate": [100, 85, 100, 85],
        "incumbent": [100, 85, 85, 85],
    }
    if peer:
        panel["peer"] = panel["candidate"]
    draft = {
        "check": "inter_judge",
        "minimum_cases": 4,
        "minimum_agreement_pct": 75,
        "minimum_pairwise_kappa": 0.5,
        "judges": {},
        "review": {
            "cohort_id": "agreement-review",
            "groups": {row: f"group-{row}" for row in CASES},
            "agreement_tolerance": 0.1,
        },
    }
    archives = {}
    for alias, scores in panel.items():
        request = deepcopy(source)
        decisions = alias == "incumbent"
        request["provider"] = {
            "id": "openai-decisions" if decisions else "openai-agents",
            "model": f"judge-{alias}",
            "configuration_sha256": "1" * 64,
        }
        if decisions:
            request["provider"]["decisions"] = {"minimum_confidence": 0.8}
        if alias == "candidate" and candidate_provider is not None:
            request["provider"] = candidate_provider
        sealed = pin_request(request)
        grades = []
        for row, score in zip(request["cases"], scores, strict=True):
            row_id = row["case"]["row_id"]
            if unanimous:
                score = 100
            output = str(score)
            if "decisions" in request["provider"]:
                levels = sealed["plan"]["decisions_levels"]
                output = decisions_output(
                    levels, None if refusal and row_id == "two" else score
                )
            grades.append(
                {
                    "row_id": row_id,
                    "case_fingerprint": row["expected_fingerprint"],
                    "response_id": f"{alias}-{row_id}",
                    "output": output,
                }
            )
        slot = f"approved-{alias}"
        draft["judges"][alias] = {
            "id": slot,
            "request": request,
            "expected_plan_fingerprint": sealed["plan_fingerprint"],
        }
        archives[alias] = collection(slot, admitted_archive(request, grades))
    sealed = prepare_judge_score_calibration(draft)
    review_rows = sealed["plan"]["reference"]["plan"]["rows"]
    disputed = next(row for row in review_rows if row["id"] == "three")
    reviews = {
        "three": [
            {
                "id": f"review-{index}",
                "reviewer": f"reviewer-{index}",
                "role": "primary",
                "label": "fail",
                "score": score,
                "critical_failure": False,
                "evidence_sha256": disputed["evidence_sha256"],
            }
            for index, score in enumerate((0.2, 0.25), 1)
        ]
    }
    return draft, {
        "plan": sealed["plan"],
        "expected_plan_fingerprint": sealed["fingerprint"],
        "judges": archives,
        "reviews": reviews if reviewed else {},
    }


class JudgeAgreementTests(unittest.TestCase):
    def test_exact_agreement_is_qualified_only_after_a_blind_review(self):
        _, request = disagreement_fixture(reviewed=False)
        report = execute_judge_score_calibration(request)
        self.assertEqual(report["decision"], "inconclusive")
        self.assertEqual(report["unreviewed_disagreements"], ["three"])
        self.assertEqual(report["pairwise"][0]["agreement_pct"], 75)
        self.assertEqual(report["pairwise"][0]["cohen_kappa"], 0.5)
        self.assertIsNone(report["fleiss_kappa"])
        _, reviewed = disagreement_fixture()
        resolved = execute_judge_score_calibration(reviewed)
        self.assertEqual(resolved["decision"], "pass")
        self.assertEqual(
            resolved["disagreements"]["three"],
            {
                "labels": {"candidate": "pass", "incumbent": "fail"},
                "reviewed_label": "fail",
            },
        )
        proof = verify_judge_score_calibration(
            {
                "request": reviewed,
                "record": resolved,
                "expected_fingerprint": resolved["fingerprint"],
            }
        )
        self.assertTrue(proof["verified"])
        self.assertNotIn(b"reviewer-1", encode_artifact(resolved))
        invalid = deepcopy(reviewed)
        invalid["reviews"]["three"][0]["evidence_sha256"] = "0" * 64
        with self.assertRaises(ArtifactError):
            execute_judge_score_calibration(invalid)

    def test_three_judges_report_pooled_agreement_and_all_pairwise_gates(self):
        draft, request = disagreement_fixture(peer=True)
        result = execute_judge_score_calibration(request)
        self.assertEqual(result["fleiss_kappa"], 0.657143)
        self.assertEqual(
            [pair["cohen_kappa"] for pair in result["pairwise"]], [0.5, 1, 0.5]
        )
        self.assertEqual(result["decision"], "pass")
        strict = prepare_judge_score_calibration(
            {**draft, "minimum_pairwise_kappa": 0.6}
        )
        report = execute_judge_score_calibration(
            {
                **request,
                "plan": strict["plan"],
                "expected_plan_fingerprint": strict["fingerprint"],
            }
        )
        self.assertEqual(report["decision"], "fail")

    def test_divergent_human_reviews_require_adjudication(self):
        _, request = disagreement_fixture()
        primary = request["reviews"]["three"]
        primary[1].update(label="pass", score=0.8)
        report = execute_judge_score_calibration(request)
        self.assertEqual(report["decision"], "inconclusive")
        self.assertEqual(report["unreviewed_disagreements"], ["three"])
        primary.append(
            {
                **primary[0],
                "id": "review-3",
                "reviewer": "reviewer-3",
                "role": "adjudication",
            }
        )
        report = execute_judge_score_calibration(request)
        self.assertEqual(report["decision"], "pass")
        self.assertEqual(report["disagreements"]["three"]["reviewed_label"], "fail")

    def test_an_abstention_or_undefined_kappa_cannot_pass(self):
        _, refused = disagreement_fixture(refusal=True)
        report = execute_judge_score_calibration(refused)
        self.assertEqual(report["decision"], "inconclusive")
        self.assertEqual(report["unavailable"], {"two": ["incumbent"]})
        self.assertEqual((report["complete_cases"], report["planned_cases"]), (3, 4))
        _, unanimous = disagreement_fixture(unanimous=True)
        report = execute_judge_score_calibration(unanimous)
        self.assertEqual(report["pairwise"][0]["agreement_pct"], 100)
        self.assertIsNone(report["pairwise"][0]["cohen_kappa"])
        self.assertEqual(report["decision"], "inconclusive")

    def test_duplicate_instrument_or_changed_case_cannot_be_sealed(self):
        draft, _ = disagreement_fixture()
        judges = draft["judges"]
        judges["incumbent"] = {**judges["candidate"], "id": "unrelated-slot"}
        with self.assertRaisesRegex(ArtifactError, "judge_agreement_instrument_reused"):
            prepare_judge_score_calibration(draft)
        draft, _ = disagreement_fixture()
        changed = draft["judges"]["incumbent"]
        changed["request"]["cases"].reverse()
        changed["expected_plan_fingerprint"] = pin_request(changed["request"])[
            "plan_fingerprint"
        ]
        with self.assertRaisesRegex(
            ArtifactError, "judge_agreement_case_or_rubric_changed"
        ):
            prepare_judge_score_calibration(draft)

    def test_release_suite_replays_review_and_retains_case_exclusions(self):
        _, run = disagreement_fixture()
        record = execute_judge_score_calibration(run)
        sealed = prepare_pair_suite(
            {
                "schema": MIXED_SUITE_PLAN_SCHEMA,
                "target": "support",
                "checks": {
                    "agreement": {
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
                "agreement": {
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
                excluded=CalibrationCohortExclusions(frozenset({"three"}), frozenset()),
            )
