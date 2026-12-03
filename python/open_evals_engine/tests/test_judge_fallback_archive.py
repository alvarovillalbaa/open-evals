"""Verify that fallback uses retained qualification and matching owner cases."""

import unittest
from copy import deepcopy

from test_judge_fallback import fallback_fixture, score_source
from test_judge_promotion_archive import promotion_owner_archives

from open_evals_engine.artifacts import ArtifactError, _fingerprint, encode_artifact
from open_evals_engine.calibration.judge_fallback import prepare_judge_fallback
from open_evals_engine.calibration.judge_fallback_archive import (
    REQUEST_SCHEMA,
    replay_archived_judge_fallback,
)


def score_entry(source):
    return {
        "artifact": source["archive"],
        "case_ids": {
            row["row_id"]: f"owner-operational-{row['row_id']}"
            for row in source["report"]["results"]
        },
    }


def archive_reference(archive_id, entry):
    return {
        "archive_id": archive_id,
        "artifact_sha256": _fingerprint(entry["artifact"]),
    }


def governed_fixture(*, policy="previous"):
    admission = fallback_fixture(policy=policy)
    reservation, records = promotion_owner_archives(admission["promotion"]["request"])
    primary = score_source(admission["candidate"], "candidate", [100, None])
    records["scores"]["operational"] = score_entry(primary)
    request = {
        "schema": REQUEST_SCHEMA,
        "admission": admission,
        "expected_plan_fingerprint": prepare_judge_fallback(admission)["fingerprint"],
        "promotion_reservation": reservation,
        "candidate": archive_reference("operational", records["scores"]["operational"]),
        "expected_route_fingerprint": None,
        "previous": None,
    }
    return request, records


class GovernedJudgeFallbackTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.request, cls.records = governed_fixture()

    def setUp(self):
        self.records_by_kind = deepcopy(self.records)
        self.opened = []

    def load_archive(self, kind, archive_id):
        self.opened.append((kind, archive_id))
        return self.records_by_kind[kind][archive_id]

    def replay(self, request):
        return replay_archived_judge_fallback(request, load_archive=self.load_archive)

    def finish_request(self):
        route = self.replay(self.request)
        prior = score_source(route["route"]["dispatch"], "previous-grade", [100])
        entry = score_entry(prior)
        self.records_by_kind["scores"]["predecessor"] = entry
        return route, {
            **self.request,
            "expected_route_fingerprint": route["fingerprint"],
            "previous": archive_reference("predecessor", entry),
        }

    def test_replays_scope_and_retained_archives(self):
        route, finish = self.finish_request()
        self.assertEqual(route["route"]["ungraded_rows"], ["two"])
        self.assertEqual(len(self.opened), 33)
        self.assertNotIn(b"owner-operational-", encode_artifact(route))
        report = self.replay(finish)
        self.assertEqual(report["route_fingerprint"], route["fingerprint"])
        self.assertEqual(report["result"]["decision"], "pass")
        self.assertEqual(report["result"]["rows"][1]["stage"], "previous")
        self.assertEqual(self.opened[-1], ("scores", "predecessor"))

    def test_a_changed_route_stops_before_reading_the_predecessor(self):
        _, finish = self.finish_request()
        self.records_by_kind["scores"]["operational"]["case_ids"]["one"] = "other"
        with self.assertRaisesRegex(
            ArtifactError, "judge_fallback_archive_route_pin_mismatch"
        ):
            self.replay(finish)
        self.assertNotIn(("scores", "predecessor"), self.opened)

    def test_rejects_matching_portable_subjects_on_a_different_owner_case(self):
        _, finish = self.finish_request()
        self.records_by_kind["scores"]["predecessor"]["case_ids"]["two"] = "other"
        with self.assertRaisesRegex(
            ArtifactError, "judge_fallback_archive_candidate_cases_changed"
        ):
            self.replay(finish)

    def test_rejects_changed_archive_digest_and_unapproved_predecessor(self):
        with self.assertRaisesRegex(
            ArtifactError, "judge_fallback_archive_pin_mismatch"
        ):
            self.replay(
                {
                    **self.request,
                    "candidate": {
                        **self.request["candidate"],
                        "artifact_sha256": "0" * 64,
                    },
                }
            )
        self.opened.clear()
        with self.assertRaisesRegex(
            ArtifactError, "judge_fallback_archive_route_pin_required"
        ):
            self.replay({**self.request, "previous": self.request["candidate"]})
        self.assertEqual(self.opened, [])

    def test_block_policy_finishes_without_a_predecessor_read(self):
        request, self.records_by_kind = governed_fixture(policy="block")
        route = self.replay(request)
        self.assertIsNone(route["route"]["dispatch"])
        report = self.replay(
            {**request, "expected_route_fingerprint": route["fingerprint"]}
        )
        self.assertEqual(report["result"]["decision"], "hard_fail")
        self.assertIsNone(report["previous"])
        self.assertEqual(len(self.opened), 66)
