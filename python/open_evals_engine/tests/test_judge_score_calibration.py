"""Verify that matched calibration compares independently collected scores."""

import unittest
from copy import deepcopy

from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.calibration.judge_repeatability_projection import (
    project_judge_repeatability,
    replay_judge_repeatability,
)
from open_evals_engine.calibration.judge_score_sources import (
    execute_judge_score_calibration,
    prepare_judge_score_calibration,
    replay_judge_score_suite_check,
    verify_judge_score_calibration,
)
from open_evals_engine.judge_scores import import_judge_scores, prepare_judge_score_plan

from test_judge_scores import archive_fixture


def admitted_archive(request, observations):
    sealed = prepare_judge_score_plan(request)
    return {
        "request": request,
        "expected_plan_fingerprint": sealed["plan_fingerprint"],
        "instrument_sha256": sealed["plan"]["instrument_sha256"],
        "observations": observations,
    }


def collection(slot, archive):
    report = import_judge_scores(archive)
    return {
        "id": slot,
        "report": report,
        "archive": archive,
        "expected_fingerprint": report["fingerprint"],
    }


def fixture(check="labels", *, row_ids=("one", "two")):
    baseline = archive_fixture(row_ids=row_ids)
    before = baseline["request"]
    after = deepcopy(before)
    after["provider"] = {
        "id": "openai-decisions",
        "model": "gpt-6-luna",
        "configuration_sha256": "a" * 64,
        "decisions": {"minimum_confidence": 0.8},
    }
    levels = prepare_judge_score_plan(after)["plan"]["decisions_levels"]
    outputs = []
    for row in baseline["observations"]:
        weights = [0, 0, 0, 0, 0, 0, 1]
        outputs.append(
            {
                **row,
                "response_id": "candidate-" + row["row_id"],
                "output": {
                    "type": "score",
                    "score": 6,
                    "confidence": 0.97,
                    "probabilities": [
                        {
                            "value": level["value"],
                            "label": level["label"],
                            "probability": weight,
                        }
                        for level, weight in zip(levels, weights, strict=True)
                    ],
                },
            }
        )
    candidate = admitted_archive(after, outputs)
    records = {
        "baseline": collection("before-1", baseline),
        "candidate": collection("after-1", candidate),
    }
    previews = {
        side: {
            "id": receipt["id"],
            "request": receipt["archive"]["request"],
            "expected_plan_fingerprint": receipt["report"]["plan_fingerprint"],
        }
        for side, receipt in records.items()
    }
    draft = {
        "check": check,
        "threshold": 95 if check == "labels" else 10,
        "pairs": [previews],
    }
    sealed = prepare_judge_score_calibration(draft)
    run = {
        "plan": sealed["plan"],
        "expected_plan_fingerprint": sealed["fingerprint"],
        "pairs": [records],
    }
    return draft, run


def repeatability_fixture(
    *, flip_limit=20, score_limit=5, refused=False, trial_count=5, opaque=False
):
    row_ids = ("a" * 64, "b" * 64) if opaque else ("one", "two")
    archive = (
        fixture(row_ids=row_ids)[1]["pairs"][0]["candidate"]["archive"]
        if refused
        else archive_fixture(row_ids=row_ids)
    )
    threshold = archive["request"]["evaluator"]["threshold"]
    trial_ids = [f"trial-{number + 1}" for number in range(trial_count)]
    draft = {
        "check": "repeatability",
        "request": archive["request"],
        "expected_plan_fingerprint": archive["expected_plan_fingerprint"],
        "trial_ids": trial_ids,
        "maximum_score_stddev": score_limit,
        "maximum_decision_flip_pct": flip_limit,
    }
    plan = prepare_judge_score_calibration(draft)
    trials = []
    for number, trial_id in enumerate(trial_ids):
        trial = deepcopy(archive)
        for row in trial["observations"]:
            row["response_id"] = f"{trial_id}-{row['row_id']}"
            if not refused:
                row["output"] = (
                    str(threshold + 1)
                    if row["row_id"] == row_ids[0] and number >= 2
                    else str(threshold - 1)
                )
            elif number == 0 and row["row_id"] == row_ids[0]:
                row["output"] = {"type": "refusal"}
        trials.append(collection(trial_id, trial))
    return draft, {
        "plan": plan["plan"],
        "expected_plan_fingerprint": plan["fingerprint"],
        "trials": trials,
    }


def projected_repeatability_fixture(**settings):
    _, request = repeatability_fixture(opaque=True, **settings)
    record = execute_judge_score_calibration(request)
    private = {
        "request": request,
        "record": record,
        "expected_fingerprint": record["fingerprint"],
    }
    return private


class JudgeScoreCalibrationTests(unittest.TestCase):
    def test_compare_and_replay_by_case_fingerprint(self):
        _, request = fixture()
        scored = execute_judge_score_calibration(request)
        self.assertEqual(scored["decision"], "fail")
        report = scored["paired_record"]["reports"][0]
        self.assertEqual(report["paired_rows"], 2)
        self.assertEqual(report["agreement_pct"], 50)
        self.assertEqual(report["disagreement_rows"], ["one"])
        self.assertTrue(
            verify_judge_score_calibration(
                {
                    "request": request,
                    "record": scored,
                    "expected_fingerprint": scored["fingerprint"],
                }
            )["verified"]
        )
        _, other = fixture("stability")
        self.assertEqual(execute_judge_score_calibration(other)["decision"], "fail")

    def test_refused_row_remains_inconclusive_and_replayable(self):
        _, request = fixture()
        case = request["pairs"][0]["candidate"]
        case["archive"]["observations"][0]["output"] = {"type": "refusal"}
        request["pairs"][0]["candidate"] = collection(case["id"], case["archive"])
        scored = execute_judge_score_calibration(request)
        self.assertEqual(scored["decision"], "inconclusive")
        self.assertIsNone(scored["paired_record"])
        self.assertEqual(scored["unavailable"], [{"id": "after-1", "row_ids": ["two"]}])
        self.assertTrue(
            verify_judge_score_calibration(
                {
                    "request": request,
                    "record": scored,
                    "expected_fingerprint": scored["fingerprint"],
                }
            )["verified"]
        )

    def test_reject_changed_cohort_evaluator_slot_and_reused_response(self):
        draft, request = fixture()
        changed = deepcopy(draft)
        source = changed["pairs"][0]["candidate"]
        source["request"]["cases"].reverse()
        source["expected_plan_fingerprint"] = prepare_judge_score_plan(
            source["request"]
        )["plan_fingerprint"]
        with self.assertRaisesRegex(
            ArtifactError, "paired_calibration_preview_cohort_changed"
        ):
            prepare_judge_score_calibration(changed)

        changed = deepcopy(draft)
        source = changed["pairs"][0]["candidate"]
        source["request"]["evaluator"]["threshold"] = 85
        source["expected_plan_fingerprint"] = prepare_judge_score_plan(
            source["request"]
        )["plan_fingerprint"]
        with self.assertRaisesRegex(
            ArtifactError, "judge_score_calibration_evaluator_changed"
        ):
            prepare_judge_score_calibration(changed)

        changed = deepcopy(request)
        changed["pairs"][0]["candidate"]["id"] = "unreserved"
        with self.assertRaisesRegex(
            ArtifactError, "judge_score_calibration_plan_changed"
        ):
            execute_judge_score_calibration(changed)

        before, after = (
            request["pairs"][0][side] for side in ("baseline", "candidate")
        )
        after["archive"]["observations"][0]["response_id"] = before["archive"][
            "observations"
        ][0]["response_id"]
        request["pairs"][0]["candidate"] = collection(after["id"], after["archive"])
        with self.assertRaisesRegex(
            ArtifactError, "judge_score_calibration_response_reused"
        ):
            execute_judge_score_calibration(request)

    def test_repeatability_gates_on_both_dispersion_and_threshold_crossing(self):
        _, request = repeatability_fixture()
        scored = execute_judge_score_calibration(request)
        self.assertEqual(scored["decision"], "fail")
        self.assertEqual(scored["trial_count"], 5)
        self.assertEqual(scored["score_threshold"], 90)
        self.assertEqual(
            scored["rows"],
            [
                {
                    "row_id": "one",
                    "pass_count": 3,
                    "mean_score": 90.2,
                    "score_stddev": 0.979796,
                    "decision_flip_pct": 60,
                    "stable": False,
                },
                {
                    "row_id": "two",
                    "pass_count": 0,
                    "mean_score": 89,
                    "score_stddev": 0,
                    "decision_flip_pct": 0,
                    "stable": True,
                },
            ],
        )
        _, inclusive = repeatability_fixture(flip_limit=60)
        self.assertEqual(execute_judge_score_calibration(inclusive)["decision"], "pass")
        _, narrow = repeatability_fixture(flip_limit=60, score_limit=0.5)
        self.assertEqual(execute_judge_score_calibration(narrow)["decision"], "fail")

    def test_project_repeatability_replays_scores_with_only_opaque_identities(self):
        for refused in (False, True):
            with self.subTest(refused=refused):
                source = projected_repeatability_fixture(refused=refused)
                sealed = project_judge_repeatability(source)
                projection = sealed["projection"]
                trial = source["request"]["trials"][0]
                private_bytes = encode_artifact(trial["archive"])
                public_bytes = encode_artifact(projection)
                for value in (
                    b"private context",
                    b"private history",
                    b"private metadata",
                    trial["archive"]["observations"][0]["response_id"].encode(),
                ):
                    self.assertIn(value, private_bytes)
                    self.assertNotIn(value, public_bytes)
                replay = {
                    "projection": projection,
                    "expected_projection_fingerprint": sealed["fingerprint"],
                }
                self.assertEqual(
                    encode_artifact(replay_judge_repeatability(replay)),
                    encode_artifact(source["record"]),
                )
                changed = deepcopy(replay)
                changed["projection"]["trials"][0]["scores"]["a" * 64] = 100
                with self.assertRaisesRegex(
                    ArtifactError, "judge_score_projection_pin_mismatch"
                ):
                    replay_judge_repeatability(changed)

    def test_projection_rejects_unverified_archives_and_clear_row_ids(self):
        source = projected_repeatability_fixture()
        source["request"]["trials"][0]["archive"]["observations"][0]["output"] = "100"
        with self.assertRaisesRegex(ArtifactError, "judge_score_report_pin_mismatch"):
            project_judge_repeatability(source)
        _, request = repeatability_fixture()
        record = execute_judge_score_calibration(request)
        with self.assertRaisesRegex(
            ArtifactError, "judge_score_projection_requires_opaque_row_ids"
        ):
            project_judge_repeatability(
                {
                    "request": request,
                    "record": record,
                    "expected_fingerprint": record["fingerprint"],
                }
            )

    def test_repeatability_replays_refusals_and_preserves_cohort_exclusions(self):
        _, request = repeatability_fixture(refused=True)
        scored = execute_judge_score_calibration(request)
        self.assertEqual(scored["decision"], "inconclusive")
        self.assertEqual(scored["unavailable"], [{"id": "trial-1", "row_ids": ["one"]}])
        self.assertEqual([row["row_id"] for row in scored["rows"]], ["two"])
        verified, exclusions = replay_judge_score_suite_check(
            {
                "request": request,
                "record": scored,
                "fingerprint": scored["fingerprint"],
            },
            request["expected_plan_fingerprint"],
        )
        self.assertEqual(verified["decision"], "inconclusive")
        self.assertEqual(exclusions.case_ids, {"one", "two"})
        self.assertTrue(
            set(scored["source_fingerprints"]) <= exclusions.source_fingerprints
        )
        changed_record = deepcopy(scored)
        changed_record["rows"][0]["pass_count"] = 0
        with self.assertRaisesRegex(
            ArtifactError, "judge_score_calibration_record_changed"
        ):
            verify_judge_score_calibration(
                {
                    "request": request,
                    "record": changed_record,
                    "expected_fingerprint": scored["fingerprint"],
                }
            )

    def test_repeatability_rejects_reused_trials_and_changed_instruments(self):
        draft, request = repeatability_fixture()
        for count in (4, 21):
            with (
                self.subTest(count=count),
                self.assertRaisesRegex(
                    ArtifactError, "invalid_judge_score_repeatability_trial_count"
                ),
            ):
                prepare_judge_score_calibration(
                    {**draft, "trial_ids": [f"trial-{n}" for n in range(count)]}
                )
        with self.assertRaisesRegex(
            ArtifactError, "reused_judge_score_repeatability_trial"
        ):
            prepare_judge_score_calibration({**draft, "trial_ids": ["trial-1"] * 5})

        with self.assertRaisesRegex(
            ArtifactError, "judge_score_repeatability_trial_not_reserved"
        ):
            execute_judge_score_calibration(
                {**request, "trials": request["trials"][::-1]}
            )

        first, second = request["trials"][:2]
        changed_archive = deepcopy(second["archive"])
        changed_archive["observations"][0]["response_id"] = first["archive"][
            "observations"
        ][0]["response_id"]
        with self.assertRaisesRegex(
            ArtifactError, "judge_score_calibration_response_reused"
        ):
            execute_judge_score_calibration(
                {
                    **request,
                    "trials": [
                        first,
                        collection(second["id"], changed_archive),
                        *request["trials"][2:],
                    ],
                }
            )

        changed_archive = deepcopy(second["archive"])
        changed_archive["request"]["evaluator"]["threshold"] = 91
        changed_archive = admitted_archive(
            changed_archive["request"], changed_archive["observations"]
        )
        with self.assertRaisesRegex(
            ArtifactError, "judge_score_repeatability_score_plan_changed"
        ):
            execute_judge_score_calibration(
                {
                    **request,
                    "trials": [
                        first,
                        collection(second["id"], changed_archive),
                        *request["trials"][2:],
                    ],
                }
            )
