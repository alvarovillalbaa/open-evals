"""Verify promotion bindings against independently retained owner archives."""

import unittest
from copy import deepcopy
from hashlib import sha256

import test_repository_release_evidence as repository_fixtures
from test_judge_promotion import promotion_fixture

from open_evals_engine.artifacts import ArtifactError, _fingerprint, encode_artifact
from open_evals_engine.calibration.archive_source import (
    bind_paired_calibration_archives,
)
from open_evals_engine.calibration.judge_promotion_archive import (
    RESERVATION_SCHEMA,
    bind_archived_judge_promotion,
    prepare_retained_promotion_reviews,
    prepare_retained_promotion_scores,
)
from open_evals_engine.calibration.judge_score_sources import (
    execute_judge_score_calibration,
)
from open_evals_engine.calibration.paired import (
    MIXED_SUITE_PLAN_SCHEMA,
    prepare_pair_suite,
)
from open_evals_engine.comparison.release import (
    PRIVATE_CALIBRATED_PLAN_SCHEMA,
    compare_release_sources,
    verify_release_sources,
)
from open_evals_engine.comparison.repository_evidence import (
    prepare_staged_repository_comparison,
)


def archived_promotion_fixture(target="authority"):
    _, request = promotion_fixture()
    scored = execute_judge_score_calibration(request)
    submission = {
        "request": request,
        "record": scored,
        "fingerprint": scored["fingerprint"],
    }
    reservation, records = promotion_owner_archives(request)
    suite = prepare_pair_suite(
        {
            "schema": MIXED_SUITE_PLAN_SCHEMA,
            "target": target,
            "checks": {
                "promotion": {
                    "kind": "judge-scores",
                    "plan_fingerprint": request["expected_plan_fingerprint"],
                }
            },
        }
    )
    calibration = {
        "plan": suite["plan"],
        "plan_fingerprint": suite["fingerprint"],
        "results": {"promotion": submission},
    }
    return calibration, reservation, records


def promotion_owner_archives(request):
    studies = request["studies"]
    accuracy = request["accuracy"]
    agreement = studies["agreement"]
    score_archives = [
        *studies["repeatability"]["trials"],
        *agreement["judges"].values(),
        *studies["evidence_view"]["views"].values(),
        request["previous"],
        accuracy["fit"]["source"],
        accuracy["holdout"]["source"],
    ]
    review_inputs = [
        {**agreement["plan"]["reference"], "reviews": agreement["reviews"]},
        accuracy["fit"]["reference"]["input"],
        accuracy["holdout"]["reference"]["input"],
    ]
    records = {"scores": {}, "reviews": {}}
    reservation = {"schema": RESERVATION_SCHEMA, "scores": {}, "reviews": {}}

    def retain(kind, artifact, aliases):
        record_id = f"{kind}-{len(records[kind]) + 1}"
        records[kind][record_id] = {
            "artifact": deepcopy(artifact),
            "case_ids": {alias: f"owner-case-{alias}" for alias in aliases},
        }
        reservation[kind][_fingerprint(artifact)] = record_id

    for source in score_archives:
        retain(
            "scores",
            source["archive"],
            [row["row_id"] for row in source["report"]["plan"]["rows"]],
        )
    for review in review_inputs:
        retain("reviews", review, [row["id"] for row in review["plan"]["rows"]])

    return reservation, records


def bind_suite(calibration, reservation, load_archive):
    raw = encode_artifact(reservation)

    def unexpected_pair(*_args):
        raise AssertionError("A judge promotion does not load paired score archives")

    return bind_paired_calibration_archives(
        calibration,
        {
            "promotion": {
                "sources_json": raw.decode(),
                "sources_fingerprint": sha256(raw).hexdigest(),
            }
        },
        collect_archive=unexpected_pair,
        is_run_id=lambda _id: True,
        load_promotion_archive=load_archive,
    )


class JudgePromotionArchiveTests(unittest.TestCase):
    def test_retention_derives_cases_and_checks_the_original_blind_packet(self):
        _, _, records = archived_promotion_fixture()
        score = records["scores"]["scores-29"]
        review = records["reviews"]["reviews-3"]
        dataset = [
            {**row["case"], "row_id": score["case_ids"][row["case"]["row_id"]]}
            for row in score["artifact"]["request"]["cases"]
        ]
        stored = prepare_retained_promotion_scores(
            score["artifact"], canonical_cases=list(reversed(dataset))
        )
        self.assertEqual(stored, score)
        self.assertEqual(
            prepare_retained_promotion_reviews(
                review["artifact"], score_archive=stored
            ),
            review,
        )
        with self.assertRaisesRegex(
            ArtifactError, "judge_promotion_archive_subject_ambiguous"
        ):
            prepare_retained_promotion_scores(
                score["artifact"],
                canonical_cases=[
                    *dataset,
                    {**dataset[0], "row_id": "duplicate-subject"},
                ],
            )
        with self.assertRaises(ArtifactError):
            prepare_retained_promotion_reviews(
                review["artifact"], score_archive=records["scores"]["scores-28"]
            )

    def test_derives_every_case_from_the_authorized_originals(self):
        calibration, reservation, records = archived_promotion_fixture()
        visited = []

        def load(kind, record_id):
            visited.append((kind, record_id))
            return records[kind][record_id]

        aliases = bind_suite(calibration, reservation, load)["promotion"]
        self.assertEqual(len(visited), 32)
        self.assertEqual(
            [len(records[kind]) for kind in ("scores", "reviews")], [29, 3]
        )
        self.assertEqual(
            aliases,
            {
                alias: f"owner-case-{alias}"
                for alias in (
                    "one",
                    "two",
                    "three",
                    "four",
                    "fit-one",
                    "fit-two",
                    "holdout-one",
                    "holdout-two",
                )
            },
        )
        self.assertEqual(len(set(visited)), len(visited))

    def test_missing_and_duplicate_reservations_fail_before_the_first_read(self):
        calibration, reservation, _ = archived_promotion_fixture()
        source = calibration["results"]["promotion"]

        def unexpected(*_args):
            self.fail("Incomplete reservations must not open archived evidence")

        changed = deepcopy(reservation)
        changed["reviews"].pop(next(iter(changed["reviews"])))
        with self.assertRaisesRegex(
            ArtifactError, "judge_promotion_archive_reservations_incomplete"
        ):
            bind_archived_judge_promotion(source, changed, load_archive=unexpected)
        changed = deepcopy(reservation)
        left, right, *_ = changed["scores"]
        changed["scores"][left] = changed["scores"][right]
        with self.assertRaisesRegex(
            ArtifactError, "judge_promotion_archive_location_reused"
        ):
            bind_archived_judge_promotion(source, changed, load_archive=unexpected)

    def test_swapped_score_revised_review_and_denied_archive_each_fail_closed(self):
        calibration, reservation, records = archived_promotion_fixture()
        source = calibration["results"]["promotion"]
        changed = deepcopy(reservation)
        left, right, *_ = changed["scores"]
        changed["scores"][left], changed["scores"][right] = (
            changed["scores"][right],
            changed["scores"][left],
        )
        with self.assertRaisesRegex(
            ArtifactError, "judge_promotion_archive_artifact_mismatch"
        ):
            bind_archived_judge_promotion(
                source, changed, load_archive=lambda kind, record: records[kind][record]
            )
        revised = deepcopy(records)
        reviews = revised["reviews"]["reviews-3"]["artifact"]["reviews"]
        reviews[next(iter(reviews))][0]["score"] = 0.9
        with self.assertRaisesRegex(
            ArtifactError, "judge_promotion_archive_artifact_mismatch"
        ):
            bind_suite(
                calibration, reservation, lambda kind, record: revised[kind][record]
            )

        def denied(kind, record):
            if kind == "reviews":
                raise PermissionError("owner cannot read review collection")
            return records[kind][record]

        with self.assertRaises(PermissionError):
            bind_suite(calibration, reservation, denied)

    def test_rejects_relabelled_holdout_and_inconsistent_review_aliases(self):
        calibration, reservation, original = archived_promotion_fixture()
        variants = [
            (
                "scores",
                "scores-29",
                "holdout-one",
                "owner-case-one",
                "judge_promotion_archive_case_binding_conflict",
            ),
            (
                "reviews",
                "reviews-3",
                "holdout-one",
                "different-owner-case",
                "judge_promotion_archive_case_binding_conflict",
            ),
            (
                "reviews",
                "reviews-3",
                "holdout-one",
                None,
                "judge_promotion_archive_case_coverage_mismatch",
            ),
        ]
        for kind, location, alias, replacement, error in variants:
            with self.subTest(kind=kind, replacement=replacement):
                records = deepcopy(original)
                case_ids = records[kind][location]["case_ids"]
                if replacement is None:
                    case_ids.pop(alias)
                else:
                    case_ids[alias] = replacement
                with self.assertRaisesRegex(ArtifactError, error):
                    bind_suite(
                        calibration,
                        reservation,
                        lambda namespace, record: records[namespace][record],
                    )

    def test_release_uses_canonical_bindings_before_projecting_case_ids(self):
        fixture = repository_fixtures.RepositoryReleaseEvidenceTests()
        fixture.setUp()
        fixture.pair["candidate"] = fixture.fixture(
            "candidate", "b", "d", passed=True, score=92
        )
        arguments = fixture.wheel_bound_arguments()
        calibration, reservation, records = archived_promotion_fixture(
            arguments["candidate"].target
        )

        def prepare():
            arguments["repository_proof"].update(
                calibration=calibration,
                calibration_case_ids=bind_suite(
                    calibration, reservation, lambda kind, record: records[kind][record]
                ),
            )
            return prepare_staged_repository_comparison(**arguments)

        bundle = prepare()
        self.assertEqual(bundle["plan"]["schema"], PRIVATE_CALIBRATED_PLAN_SCHEMA)
        self.assertNotIn(b"owner-case-", encode_artifact(bundle))
        record = compare_release_sources(
            {key: bundle[key] for key in ("plan", "sources")}
        )
        self.assertEqual(record["decision"], "pass")
        self.assertTrue(
            verify_release_sources(
                {
                    "record": record,
                    "sources": bundle["sources"],
                    "expected_plan_fingerprint": bundle["plan_fingerprint"],
                }
            )["verified"]
        )
        for by_kind in records.values():
            for entry in by_kind.values():
                if "holdout-one" in entry["case_ids"]:
                    entry["case_ids"]["holdout-one"] = "source-row-private"
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            prepare()
