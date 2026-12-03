"""Verify that fallback uses only the approved predecessor and ungraded rows."""

import unittest
from copy import deepcopy

from test_judge_agreement import decisions_output
from test_judge_promotion import archive, promotion_fixture
from test_judge_score_calibration import collection
from test_judge_view_sensitivity import pin_request

from open_evals_engine.artifacts import ArtifactError
from open_evals_engine.calibration.judge_fallback import (
    prepare_judge_fallback,
    route_judge_fallback,
    run_judge_fallback,
    verify_judge_fallback,
)
from open_evals_engine.calibration.judge_score_sources import (
    execute_judge_score_calibration,
)

CANDIDATE = {
    "id": "openai-decisions",
    "model": "gpt-6-luna",
    "configuration_sha256": "a" * 64,
    "decisions": {"minimum_confidence": 0.8},
}
PREVIOUS = {
    "id": "openai-agents",
    "model": "fixture-rubric-model",
    "configuration_sha256": "b" * 64,
}


def approval(request):
    return {
        "request": request,
        "expected_plan_fingerprint": pin_request(request)["plan_fingerprint"],
    }


def fallback_fixture(
    *, candidate=CANDIDATE, previous=PREVIOUS, policy="previous", **settings
):
    _, qualification = promotion_fixture(
        candidate_provider=candidate,
        previous_provider=previous,
        fallback=policy,
        **settings,
    )
    promoted = execute_judge_score_calibration(qualification)
    trial = qualification["studies"]["repeatability"]["trials"][0]
    primary = deepcopy(trial["archive"]["request"])
    predecessor = deepcopy(qualification["previous"]["archive"]["request"])
    for draft in (primary, predecessor):
        draft["cases"] = draft["cases"][:2]
        for row in draft["cases"]:
            case = row["case"]
            case["input"] = f"Operational {case['input']}"
    return {
        "promotion": {
            "request": qualification,
            "record": promoted,
            "expected_fingerprint": promoted["fingerprint"],
        },
        "candidate": approval(primary),
        "previous": approval(predecessor) if policy == "previous" else None,
    }


def score_source(dispatch, slot, scores):
    source = archive(dispatch["request"], slot, scores)
    source.pop("id")
    return source


def routing(admission, primary):
    return {
        "admission": admission,
        "expected_plan_fingerprint": prepare_judge_fallback(admission)["fingerprint"],
        "candidate": primary,
    }


def outcome(route_input, route, previous):
    return {
        "routing": route_input,
        "expected_route_fingerprint": route["fingerprint"],
        "previous": previous,
    }


class JudgeFallbackTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.admission = fallback_fixture()

    def test_dispatches_and_replays_only_ungraded_rows(self):
        primary = score_source(self.admission["candidate"], "candidate", [100, None])
        route_input = routing(self.admission, primary)
        route = route_judge_fallback(route_input)
        self.assertEqual(route["ungraded_rows"], ["two"])
        self.assertEqual(
            route["dispatch"]["request"]["cases"],
            self.admission["previous"]["request"]["cases"][1:],
        )
        previous = score_source(route["dispatch"], "previous", [100])
        request = outcome(route_input, route, previous)
        record = run_judge_fallback(request)
        self.assertEqual(record["decision"], "pass")
        self.assertEqual(
            [row["stage"] for row in record["rows"]], ["candidate", "previous"]
        )
        self.assertEqual(record["rows"][1]["primary_annotation"], "decisions_refusal")
        self.assertEqual(
            record["previous_fingerprint"], previous["expected_fingerprint"]
        )
        proof = {
            "request": request,
            "record": record,
            "expected_fingerprint": record["fingerprint"],
        }
        self.assertTrue(verify_judge_fallback(proof)["verified"])
        with self.assertRaisesRegex(ArtifactError, "judge_fallback_record_mismatch"):
            verify_judge_fallback(
                {**proof, "record": {**record, "decision": "soft_fail"}}
            )

    def test_preserves_a_valid_failure_and_blocks_a_second_grade(self):
        primary = score_source(self.admission["candidate"], "candidate", [85, 100])
        route_input = routing(self.admission, primary)
        route = route_judge_fallback(route_input)
        self.assertEqual(route["ungraded_rows"], [])
        self.assertIsNone(route["dispatch"])
        record = run_judge_fallback(outcome(route_input, route, None))
        self.assertEqual(record["decision"], primary["report"]["decision"])
        self.assertEqual(record["rows"][0]["score"], 85)
        self.assertFalse(record["rows"][0]["passed"])
        with self.assertRaisesRegex(ArtifactError, "judge_fallback_unrequested_source"):
            run_judge_fallback(outcome(route_input, route, primary))

    def test_block_policy_preserves_missing_grade(self):
        admission = fallback_fixture(policy="block")
        primary = score_source(admission["candidate"], "candidate", [100, None])
        route_input = routing(admission, primary)
        route = route_judge_fallback(route_input)
        self.assertEqual(route["ungraded_rows"], ["two"])
        self.assertIsNone(route["dispatch"])
        record = run_judge_fallback(outcome(route_input, route, None))
        self.assertEqual(record["decision"], primary["report"]["decision"])
        self.assertIsNone(record["rows"][1]["score"])
        with self.assertRaisesRegex(
            ArtifactError, "judge_fallback_block_forbids_previous"
        ):
            prepare_judge_fallback(
                {**admission, "previous": self.admission["previous"]}
            )

    def test_accepts_settled_low_confidence_but_rejects_an_incomplete_archive(self):
        source = score_source(self.admission["candidate"], "candidate", [100, 100])
        levels = source["report"]["plan"]["decisions_levels"]
        source["archive"]["observations"][1]["output"] = decisions_output(
            levels, 100, confidence=0.7
        )
        primary = collection("candidate", source["archive"])
        primary.pop("id")
        route_input = routing(self.admission, primary)
        route = route_judge_fallback(route_input)
        self.assertEqual(route["ungraded_rows"], ["two"])
        self.assertEqual(
            primary["report"]["results"][1]["annotation"], "decisions_low_confidence"
        )
        primary["archive"]["observations"].pop()
        with self.assertRaises(ArtifactError):
            route_judge_fallback(route_input)

    def test_requires_passing_promotion_and_matching_evidence(self):
        failed = fallback_fixture(false_pass=True)
        with self.assertRaisesRegex(
            ArtifactError, "judge_fallback_requires_passed_promotion"
        ):
            prepare_judge_fallback(failed)
        wider = fallback_fixture(previous_view="context_aware")
        with self.assertRaisesRegex(
            ArtifactError, "judge_fallback_evidence_scope_changed"
        ):
            prepare_judge_fallback(wider)
        candidate = deepcopy(self.admission["candidate"]["request"])
        candidate["dataset"]["threshold"] = 0
        with self.assertRaisesRegex(ArtifactError, "judge_fallback_candidate_changed"):
            prepare_judge_fallback({**self.admission, "candidate": approval(candidate)})
        previous = deepcopy(self.admission["previous"]["request"])
        previous["cases"][1]["case"]["output"] = "Different subject"
        with self.assertRaisesRegex(ArtifactError, "judge_fallback_cases_changed"):
            prepare_judge_fallback({**self.admission, "previous": approval(previous)})

    def test_requires_the_pinned_subset_and_distinct_responses(self):
        primary = score_source(self.admission["candidate"], "shared", [100, None])
        route_input = routing(self.admission, primary)
        route = route_judge_fallback(route_input)
        with self.assertRaises(ArtifactError):
            run_judge_fallback(outcome(route_input, route, None))
        previous = score_source(self.admission["previous"], "previous", [100, 100])
        with self.assertRaisesRegex(
            ArtifactError, "judge_fallback_previous_source_changed"
        ):
            run_judge_fallback(outcome(route_input, route, previous))
        reused = score_source(route["dispatch"], "shared", [100])
        with self.assertRaisesRegex(ArtifactError, "judge_fallback_response_reused"):
            run_judge_fallback(outcome(route_input, route, reused))
