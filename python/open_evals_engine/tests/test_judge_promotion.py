"""Verify that promotion replays every required check for the same judge."""

import unittest
from copy import deepcopy

from test_heldout_calibration import fixture as threshold_fixture
from test_judge_agreement import decisions_output, disagreement_fixture
from test_judge_score_calibration import admitted_archive, collection
from test_judge_view_sensitivity import pin_request, view_fixture

from open_evals_engine.artifacts import ArtifactError, _fingerprint, encode_artifact
from open_evals_engine.calibration.heldout import collect_reference_cohort
from open_evals_engine.calibration.judge_score_review import prepare_judge_score_review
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
from open_evals_engine.judge_scores import prepare_judge_score_plan


def archive(request, slot, scores):
    levels = prepare_judge_score_plan(request)["plan"].get("decisions_levels")
    observations = []
    for row, score in zip(request["cases"], scores, strict=True):
        row_id = row["case"]["row_id"]
        observations.append(
            {
                "row_id": row_id,
                "case_fingerprint": row["expected_fingerprint"],
                "response_id": f"{slot}-{row_id}",
                "output": decisions_output(levels, score) if levels else str(score),
            }
        )
    return collection(slot, admitted_archive(request, observations))


def original_plan(draft):
    sealed = prepare_judge_score_calibration(draft)
    return {"plan": sealed["plan"], "expected_plan_fingerprint": sealed["fingerprint"]}


def accuracy_fixture(base, split, *, false_pass=False, reused_subject=False):
    request = deepcopy(base)
    request["cases"] = request["cases"][:2]
    for row in request["cases"]:
        case = row["case"]
        case["row_id"] = f"{split}-{case['row_id']}"
        if not reused_subject:
            case["input"] = f"Independent {case['row_id']}"
    sealed = pin_request(request)
    scores = [100, 100 if false_pass else 85]
    source = archive(request, split, scores)
    source.pop("id")
    source["expected_archive_sha256"] = _fingerprint(source["archive"])
    review = prepare_judge_score_review(
        {
            "score_plan": {
                "request": request,
                "expected_plan_fingerprint": sealed["plan_fingerprint"],
            },
            "cohort_id": split,
            "groups": {row["case"]["row_id"]: split for row in request["cases"]},
            "agreement_tolerance": 0.1,
        }
    )
    reviews = {}
    for index, row in enumerate(review["plan"]["rows"]):
        row_id = row["id"]
        reviews[row_id] = [
            {
                "id": f"{row_id}-review-{reviewer}",
                "reviewer": f"reviewer-{reviewer}",
                "role": "primary",
                "label": "pass" if index == 0 else "fail",
                "score": 1 if index == 0 else 0.15,
                "critical_failure": False,
                "evidence_sha256": row["evidence_sha256"],
            }
            for reviewer in (1, 2)
        ]
    reference = {
        "plan": review["plan"],
        "plan_fingerprint": review["plan_fingerprint"],
        "reviews": reviews,
    }
    report = collect_reference_cohort(reference)
    return {
        "score_plan_fingerprint": sealed["plan_fingerprint"],
        "reference_plan_fingerprint": review["plan_fingerprint"],
    }, {
        "source": source,
        "reference": {
            "input": reference,
            "report": report,
            "expected_report_fingerprint": report["fingerprint"],
        },
    }


def promotion_fixture(
    *,
    trial_count=20,
    false_pass=False,
    reused_subject=False,
    reviewed=True,
    all_views=True,
    fallback="previous",
    candidate_provider=None,
    previous_provider=None,
    previous_view=None,
):
    _, agreement = disagreement_fixture(
        reviewed=reviewed, candidate_provider=candidate_provider
    )
    candidate = agreement["judges"]["candidate"]
    base = candidate["archive"]["request"]
    scores = [100, 85, 100, 85]
    slots = [f"reliability-{index}" for index in range(trial_count)]
    repeatability = {
        **original_plan(
            {
                "check": "repeatability",
                "request": base,
                "expected_plan_fingerprint": candidate["report"]["plan_fingerprint"],
                "trial_ids": slots,
                "maximum_score_stddev": 0,
                "maximum_decision_flip_pct": 0,
            }
        ),
        "trials": [archive(base, slot, scores) for slot in slots],
    }
    previous_request = deepcopy(base)
    previous_request["judge"]["request"]["template"] += " Apply the archived rubric."
    if previous_provider is not None:
        previous_request["provider"] = previous_provider
    if previous_view is not None:
        previous_request["judge"]["request"]["judge_view"] = {"profile": previous_view}
    pin_request(previous_request)
    previous = archive(previous_request, "previous", scores)

    view_draft, _ = view_fixture(max_delta=10, max_flips=50)
    if not all_views:
        view_draft["views"].pop("trace_forensic")
    view_scores = {}
    for profile, source in view_draft["views"].items():
        request = source["request"]
        request["provider"] = base["provider"]
        source["expected_plan_fingerprint"] = pin_request(request)["plan_fingerprint"]
        view_scores[profile] = archive(request, source["id"], (100, 85))
    evidence_view = {**original_plan(view_draft), "views": view_scores}
    studies = {
        "repeatability": repeatability,
        "agreement": agreement,
        "evidence_view": evidence_view,
    }

    fit, fitting = accuracy_fixture(base, "fit")
    holdout, qualifying = accuracy_fixture(
        base, "holdout", false_pass=false_pass, reused_subject=reused_subject
    )
    policy = {
        **threshold_fixture()[0]["policy"],
        "thresholds": [0.9],
        "agreement_tolerance": 0.1,
        "minimum_labels_per_class": 1,
        "maximum_false_positive_rate": 0,
    }
    draft = {
        "check": "promotion",
        "candidate": candidate["report"]["plan"]["instrument_sha256"],
        "previous": previous["report"]["plan"]["instrument_sha256"],
        "baseline_plan_fingerprint": previous["report"]["plan_fingerprint"],
        "fallback": fallback,
        "studies": {
            name: study["expected_plan_fingerprint"] for name, study in studies.items()
        },
        "accuracy": {"fit": fit, "holdout": holdout, "policy": policy},
    }
    return draft, {
        **original_plan(draft),
        "studies": studies,
        "accuracy": {"fit": fitting, "holdout": qualifying},
        "previous": previous,
    }


class JudgePromotionTests(unittest.TestCase):
    def test_promotes_only_a_complete_and_replayed_evidence_set(self):
        _, request = promotion_fixture()
        report = execute_judge_score_calibration(request)
        self.assertEqual(report["decision"], "pass")
        self.assertEqual(report["candidate_view"], "rubric_only")
        self.assertEqual(report["fallback"], "previous")
        self.assertTrue(report["baseline_available"])
        self.assertEqual(
            report["accuracy"]["assessment"]["rates"]["false_positive_rate"], 0
        )
        verified = verify_judge_score_calibration(
            {
                "request": request,
                "record": report,
                "expected_fingerprint": report["fingerprint"],
            }
        )
        self.assertTrue(verified["verified"])
        self.assertNotIn(b"reviewer-1", encode_artifact(report))

    def test_a_false_pass_or_unreviewed_disagreement_blocks_promotion(self):
        _, request = promotion_fixture(false_pass=True)
        report = execute_judge_score_calibration(request)
        self.assertEqual(report["decision"], "fail")
        self.assertEqual(report["accuracy"]["assessment"]["counts"]["fp"], 1)
        _, request = promotion_fixture(reviewed=False)
        report = execute_judge_score_calibration(request)
        self.assertEqual(report["decision"], "inconclusive")
        self.assertEqual(report["studies"]["agreement"]["decision"], "inconclusive")

    def test_rejects_mismatched_instruments_and_partial_studies(self):
        draft, request = promotion_fixture()
        swapped = {
            **draft,
            "previous": draft["candidate"],
            "candidate": draft["previous"],
        }
        with self.assertRaisesRegex(
            ArtifactError, "judge_promotion_candidate_instrument_mismatch"
        ):
            execute_judge_score_calibration({**request, **original_plan(swapped)})
        for settings, reason in (
            ({"trial_count": 10}, "judge_promotion_requires_twenty_trials"),
            ({"all_views": False}, "judge_promotion_requires_all_evidence_views"),
            ({"reused_subject": True}, "judge_promotion_holdout_overlap"),
        ):
            with (
                self.subTest(settings=settings),
                self.assertRaisesRegex(ArtifactError, reason),
            ):
                execute_judge_score_calibration(promotion_fixture(**settings)[1])

    def test_rejects_relabelled_baseline_subject_and_reused_response(self):
        draft, request = promotion_fixture()
        original = request["previous"]["archive"]
        changed = deepcopy(original["request"])
        changed["cases"][0]["case"]["output"] = "Different baseline output"
        pin_request(changed)
        baseline = archive(changed, "previous", [100, 85, 100, 85])
        draft["baseline_plan_fingerprint"] = baseline["report"]["plan_fingerprint"]
        with self.assertRaisesRegex(ArtifactError, "judge_promotion_baseline_mismatch"):
            execute_judge_score_calibration(
                {**request, **original_plan(draft), "previous": baseline}
            )

        duplicate = deepcopy(original)
        trial = request["studies"]["repeatability"]["trials"][0]["archive"]
        duplicate["observations"][0]["response_id"] = trial["observations"][0][
            "response_id"
        ]
        with self.assertRaisesRegex(ArtifactError, "judge_promotion_response_reused"):
            execute_judge_score_calibration(
                {**request, "previous": collection("previous", duplicate)}
            )

    def test_release_checks_every_promotional_cohort(self):
        _, request = promotion_fixture()
        record = execute_judge_score_calibration(request)
        sealed = prepare_pair_suite(
            {
                "schema": MIXED_SUITE_PLAN_SCHEMA,
                "target": "authority",
                "checks": {
                    "promotion": {
                        "kind": "judge-scores",
                        "plan_fingerprint": request["expected_plan_fingerprint"],
                    }
                },
            }
        )
        suite = {
            "plan": sealed["plan"],
            "plan_fingerprint": sealed["fingerprint"],
            "results": {
                "promotion": {
                    "request": request,
                    "record": record,
                    "fingerprint": record["fingerprint"],
                }
            },
        }
        self.assertEqual(check_pair_suite(suite, for_release=True)["decision"], "pass")
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            check_pair_suite(
                suite,
                for_release=True,
                excluded=CalibrationCohortExclusions(
                    frozenset({"holdout-one"}), frozenset()
                ),
            )
