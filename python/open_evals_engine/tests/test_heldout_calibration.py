import json
import os
import re
import shutil
import subprocess
import sys
import unittest
from copy import deepcopy
from hashlib import sha256
from http.client import HTTPConnection
from pathlib import Path
from threading import Thread
from unittest.mock import patch
from wsgiref.simple_server import WSGIRequestHandler, make_server

from open_evals_engine import __file__ as ENGINE_MODULE
from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.calibration.heldout import (
    PLAN_SCHEMA,
    PROMPTFOO_CASE_SCHEMA,
    REFERENCE_COHORT_PLAN_SCHEMA,
    REFERENCE_REVIEW_SUBMISSION_SCHEMA,
    SOURCE_PLAN_SCHEMA,
    SOURCE_QUALIFICATION_SCHEMA,
    SYSTEM_CASE_SCHEMA,
    assemble_reference_review_submissions,
    collect_reference_cohort,
    fit_judge_from_reference_cohort,
    fit_judge_threshold,
    prepare_blind_review,
    prepare_calibration_manifest_row,
    prepare_calibration_row,
    prepare_reference_cohort,
    prepare_reference_review_assignments,
    prepare_reference_review_packet,
    project_blind_review,
    qualify_judge_from_reference_cohort,
    qualify_judge_threshold,
    resolve_review_reference,
    verify_calibration_request,
    verify_judge_calibration,
    verify_reference_cohort,
    verify_reference_review_packet,
)
from open_evals_engine.calibration.promptfoo_review import project_promptfoo_review_case
from open_evals_engine.calibration.review_page import render_reference_review_page
from open_evals_engine.promptfoo import import_promptfoo
from open_evals_engine.worker_api import create_app

INSTRUMENT = {"provider": "test", "model": "fixed-scorer", "prompt_sha256": "a" * 64}
PACKAGE = Path(__file__).resolve().parents[1]
TOKEN = "calibration-test-only-not-a-real-credential"


class QuietHandler(WSGIRequestHandler):
    def log_message(self, *args):
        pass


def labeled(case_id, group, score, label, reference_score=None):
    view = project_blind_review(
        {
            "id": case_id,
            "evidence": {
                "input": case_id,
                "output": "Fictional result",
                "rubric": "Check the result",
            },
        }
    )
    pin = view["evidence_sha256"]
    primary = 0.9 if label == "pass" else 0.2
    return {
        "id": case_id,
        "group": group,
        "evidence_sha256": pin,
        "prediction": {
            **INSTRUMENT,
            "request_id": "pred-" + case_id,
            "score": score,
            "evidence_sha256": pin,
        },
        "reviews": [
            {
                "id": f"{case_id}-review-{index}",
                "reviewer": f"reviewer-{index}",
                "role": "primary",
                "label": label,
                "score": primary if reference_score is None else reference_score,
                "critical_failure": False,
                "evidence_sha256": pin,
            }
            for index in (1, 2)
        ],
    }


def fixture():
    calibration = [
        labeled("cal-a", "fit-one", 0.90, "pass"),
        labeled("cal-b", "fit-one", 0.86, "pass"),
        labeled("cal-c", "fit-two", 0.51, "fail"),
        labeled("cal-d", "fit-two", 0.23, "fail"),
    ]
    holdout = [
        labeled("eval-a", "test-one", 0.79, "pass"),
        labeled("eval-b", "test-one", 0.88, "pass"),
        labeled("eval-c", "test-two", 0.85, "fail"),
        labeled("eval-d", "test-two", 0.22, "fail"),
    ]
    return {
        "schema": PLAN_SCHEMA,
        "instrument": INSTRUMENT,
        "policy": {
            "thresholds": [0.8, 0.5, 0.6],
            "minimum_labels_per_class": 2,
            "minimum_class_coverage": 0.75,
            "minimum_reference_coverage": 0.75,
            "maximum_false_positive_rate": 0.25,
            "maximum_false_negative_rate": 0.25,
            "agreement_tolerance": 0.1,
        },
        "calibration_rows": calibration,
        "holdout_manifest": [
            {key: row[key] for key in ("id", "group", "evidence_sha256")}
            for row in holdout
        ],
    }, holdout


def qualification(fit, holdout):
    return {"fit": fit, "fit_fingerprint": fit["fingerprint"], "holdout_rows": holdout}


def reference_cohort_fixture():
    rows = [
        labeled("accepted", "one", 0.9, "pass"),
        labeled("critical", "two", 0.9, "pass"),
        labeled("unanswered", "two", None, "input_missing"),
        labeled("pending", "three", 0.4, "fail"),
    ]
    for receipt in rows[1]["reviews"]:
        receipt["critical_failure"] = True
    draft = {
        "schema": REFERENCE_COHORT_PLAN_SCHEMA,
        "cohort_id": "fictional-failure-review",
        "agreement_tolerance": 0.1,
        "rows": [prepare_calibration_manifest_row(system_case(row)) for row in rows],
    }
    return draft, {row["id"]: row["reviews"] for row in rows[:3]}


def system_case(row, *, missing=False):
    return {
        "schema": SYSTEM_CASE_SCHEMA,
        "id": row["id"],
        "group": row["group"],
        "source_sha256": sha256(row["id"].encode()).hexdigest(),
        "instrument": INSTRUMENT,
        "evidence": {
            "input": row["id"],
            "output": "Fictional result",
            "rubric": "Check the result",
        },
        "observation": None
        if missing
        else {key: row["prediction"][key] for key in ("request_id", "score")},
    }


def review_submission_fixture(*, complete_assignment=False):
    draft, reviews = reference_cohort_fixture()
    if complete_assignment:
        draft["rows"] = [
            row for row in draft["rows"] if row["id"] in ("accepted", "critical")
        ]
    sealed = prepare_reference_cohort(draft)
    accepted = system_case(labeled("accepted", "one", 0.9, "pass"))
    critical = system_case(labeled("critical", "two", 0.9, "pass"))
    shared = prepare_reference_review_packet({**sealed, "cases": [accepted, critical]})
    subset = prepare_reference_review_packet({**sealed, "cases": [accepted]})
    adjudication = {
        **reviews["accepted"][0],
        "id": "accepted-adjudication",
        "reviewer": "reviewer-3",
        "role": "adjudication",
    }
    dissent = {**reviews["accepted"][1], "label": "fail", "score": 0.2}
    request = {
        **sealed,
        "packets": [
            {
                "packet": shared,
                "expected_packet_fingerprint": shared["fingerprint"],
                "assignments": [
                    {"reviewer": "reviewer-1", "role": "primary"},
                    {"reviewer": "reviewer-3", "role": "adjudication"},
                ],
            },
            {
                "packet": subset,
                "expected_packet_fingerprint": subset["fingerprint"],
                "assignments": [{"reviewer": "reviewer-2", "role": "primary"}],
            },
        ],
        "submissions": [
            {
                "schema": REFERENCE_REVIEW_SUBMISSION_SCHEMA,
                "plan_fingerprint": sealed["plan_fingerprint"],
                "packet_fingerprint": packet["fingerprint"],
                "reviews": entries,
            }
            for packet, entries in (
                (
                    shared,
                    {
                        "accepted": [reviews["accepted"][0]],
                        "critical": [reviews["critical"][0]],
                    },
                ),
                (subset, {"accepted": [dissent]}),
                (shared, {"accepted": [adjudication]}),
            )
        ],
    }
    if complete_assignment:
        remaining = prepare_reference_review_packet({**sealed, "cases": [critical]})
        request["packets"].append(
            {
                "packet": remaining,
                "expected_packet_fingerprint": remaining["fingerprint"],
                "assignments": [{"reviewer": "reviewer-2", "role": "primary"}],
            }
        )
    return request


def reviewed_cohort(name, rows):
    cases = [system_case(row) for row in rows]
    sealed = prepare_reference_cohort(
        {
            "schema": REFERENCE_COHORT_PLAN_SCHEMA,
            "cohort_id": name,
            "agreement_tolerance": 0.1,
            "rows": [prepare_calibration_manifest_row(case) for case in cases],
        }
    )
    packet = prepare_reference_review_packet({**sealed, "cases": cases})
    assignments = [
        {"reviewer": f"reviewer-{index}", "role": "primary"} for index in (1, 2)
    ]
    issue = {
        **sealed,
        "packets": [
            {
                "packet": packet,
                "expected_packet_fingerprint": packet["fingerprint"],
                "assignments": assignments,
            }
        ],
    }
    collection = assemble_reference_review_submissions(
        {
            **issue,
            "expected_assignment_fingerprint": prepare_reference_review_assignments(
                issue
            )["fingerprint"],
            "submissions": [
                {
                    "schema": REFERENCE_REVIEW_SUBMISSION_SCHEMA,
                    "plan_fingerprint": sealed["plan_fingerprint"],
                    "packet_fingerprint": packet["fingerprint"],
                    "reviews": {row["id"]: [row["reviews"][index]] for row in rows},
                }
                for index in range(len(assignments))
            ],
        }
    )
    report = collect_reference_cohort(collection)
    return (
        sealed,
        {
            "cases": cases,
            "reference": {
                "input": collection,
                "report": report,
                "expected_report_fingerprint": report["fingerprint"],
            },
        },
    )


def cohort_calibration_fixture():
    plan, holdout = fixture()
    _, fit_source = reviewed_cohort("fit-review", plan["calibration_rows"])
    holdout_plan, holdout_source = reviewed_cohort("holdout-review", holdout)
    return (
        {
            **fit_source,
            "instrument": INSTRUMENT,
            "policy": plan["policy"],
            "holdout": holdout_plan,
        },
        holdout_source,
    )


class HeldOutCalibrationTests(unittest.TestCase):
    def test_release_evidence_batch_uses_the_blind_view_digest(self):
        evidence = {
            "input": None,
            "output": [
                {"id": "context", "value": {"𐀀": 1e-7, "\ue000": [1.25, -1e-6]}}
            ],
            "rubric": "Synthetic grading",
        }
        observed = project_blind_review({"id": "prior-review", "evidence": evidence})
        request = {
            "schema": "open-evals-calibration-evidence-disjointness-v1",
            "qualification_evidence_sha256": ["a" * 64],
            "release_evidence": [evidence],
        }
        self.assertEqual(
            verify_calibration_request(request), {"verified": True, "observed_count": 1}
        )
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_evidence_overlap"
        ):
            verify_calibration_request(
                {
                    **request,
                    "qualification_evidence_sha256": [observed["evidence_sha256"]],
                }
            )
        with self.assertRaisesRegex(ArtifactError, "invalid_calibration_evidence"):
            verify_calibration_request({**request, "release_evidence": [evidence] * 17})

    def test_fit_and_qualify_join_verified_cohort_reviews_to_source_cases(self):
        request, holdout = cohort_calibration_fixture()
        fit = fit_judge_from_reference_cohort(request)
        self.assertEqual(fit["decision"], "pass")
        self.assertEqual(fit["threshold"], 0.8)
        self.assertEqual(
            fit["plan"]["holdout_manifest"], request["holdout"]["plan"]["rows"]
        )
        reordered = deepcopy(request)
        reordered["cases"].reverse()
        for receipts in reordered["reference"]["input"]["reviews"].values():
            receipts.reverse()
        self.assertEqual(fit_judge_from_reference_cohort(reordered), fit)
        calibration_rows = [
            prepare_calibration_row(
                {
                    "case": case,
                    "reviews": request["reference"]["input"]["reviews"][case["id"]],
                }
            )
            for case in request["cases"]
        ]
        self.assertEqual(fit["plan"]["calibration_rows"], calibration_rows)
        self.assertNotIn(b"Fictional result", encode_artifact(fit))
        check = {**holdout, "fit": fit, "fit_fingerprint": fit["fingerprint"]}
        qualified = qualify_judge_from_reference_cohort(check)
        self.assertEqual(qualified["schema"], SOURCE_QUALIFICATION_SCHEMA)
        self.assertEqual(qualified["decision"], "fail")
        self.assertEqual(qualified["assessment"]["counts"]["fp"], 1)
        self.assertEqual(qualified["assessment"]["counts"]["fn"], 1)
        self.assertEqual(
            verify_judge_calibration(qualified)["fingerprint"], qualified["fingerprint"]
        )

    def test_cohort_calibration_rejects_stale_reports_and_substituted_sources(self):
        request, holdout = cohort_calibration_fixture()
        fit = fit_judge_from_reference_cohort(request)
        check = {**holdout, "fit": fit, "fit_fingerprint": fit["fingerprint"]}
        cases = request["cases"]
        for replacement in (
            {**cases[0], "source_sha256": "0" * 64},
            {**cases[0], "group": "substituted"},
            {
                **cases[0],
                "evidence": {**cases[0]["evidence"], "output": "Different evidence"},
            },
            cases[1],
        ):
            with (
                self.subTest(replacement=replacement),
                self.assertRaisesRegex(
                    ArtifactError, "calibration_reference_case_pin_mismatch"
                ),
            ):
                fit_judge_from_reference_cohort(
                    {**request, "cases": [replacement, *cases[1:]]}
                )
        with self.assertRaisesRegex(
            ArtifactError, "calibration_reference_case_coverage_mismatch"
        ):
            fit_judge_from_reference_cohort({**request, "cases": cases[:-1]})
        with self.assertRaisesRegex(ArtifactError, "calibration_holdout_overlap"):
            holdout_plan = {
                key: request["reference"]["input"][key]
                for key in ("plan", "plan_fingerprint")
            }
            fit_judge_from_reference_cohort({**request, "holdout": holdout_plan})
        with self.assertRaisesRegex(
            ArtifactError, "calibration_holdout_manifest_mismatch"
        ):
            qualify_judge_from_reference_cohort(
                {**check, "reference": request["reference"], "cases": cases}
            )
        with self.assertRaisesRegex(
            ArtifactError, "calibration_fit_fingerprint_mismatch"
        ):
            qualify_judge_from_reference_cohort({**check, "fit_fingerprint": "0" * 64})
        with self.assertRaisesRegex(
            ArtifactError, "calibration_reference_tolerance_mismatch"
        ):
            fit_judge_from_reference_cohort(
                {**request, "policy": {**request["policy"], "agreement_tolerance": 0.2}}
            )
        edited = deepcopy(check)
        report = edited["reference"]["report"]
        report["counts"]["pass"] += 1
        report.pop("fingerprint")
        report["fingerprint"] = sha256(encode_artifact(report)).hexdigest()
        edited["reference"]["expected_report_fingerprint"] = report["fingerprint"]
        with self.assertRaisesRegex(ArtifactError, "reference_cohort_replay_mismatch"):
            qualify_judge_from_reference_cohort(edited)

    def test_merge_assigned_exports_replays_disagreement_and_adjudication(self):
        request = review_submission_fixture()
        collected = assemble_reference_review_submissions(request)
        self.assertEqual(
            encode_artifact(collected),
            encode_artifact(
                assemble_reference_review_submissions(
                    {
                        **request,
                        "packets": request["packets"][::-1],
                        "submissions": request["submissions"][::-1],
                    }
                )
            ),
        )
        raw = encode_artifact(collected)
        self.assertNotIn(b"Fictional result", raw)
        report = collect_reference_cohort(collected)
        self.assertEqual(
            report["counts"],
            {"pass": 1, "fail": 0, "input_missing": 0, "unresolved": 3},
        )
        self.assertIn(
            "accepted-adjudication",
            report["references"][0]["resolution"]["source_judgment_ids"],
        )
        self.assertEqual(
            assemble_reference_review_submissions({**request, "submissions": []})[
                "reviews"
            ],
            {},
        )

    def test_sealed_assignments_pin_the_complete_case_roster_before_collection(self):
        collection = review_submission_fixture(complete_assignment=True)
        issue = {
            key: value for key, value in collection.items() if key != "submissions"
        }
        sealed = prepare_reference_review_assignments(issue)
        self.assertEqual(sealed["plan_fingerprint"], collection["plan_fingerprint"])
        self.assertNotIn(b"Fictional result", encode_artifact(sealed))
        reordered = deepcopy(issue)
        reordered["packets"].reverse()
        for packet in reordered["packets"]:
            packet["assignments"].reverse()
        self.assertEqual(prepare_reference_review_assignments(reordered), sealed)

        request = {
            **collection,
            "expected_assignment_fingerprint": sealed["fingerprint"],
        }
        merged = assemble_reference_review_submissions(request)
        self.assertEqual(merged, assemble_reference_review_submissions(collection))
        self.assertEqual(collect_reference_cohort(merged)["counts"]["unresolved"], 1)

        substituted = deepcopy(request)
        substituted["submissions"] = []
        substituted["packets"][1]["assignments"][0]["reviewer"] = "different-reviewer"
        with self.assertRaisesRegex(
            ArtifactError, "reference_review_assignment_pin_mismatch"
        ):
            assemble_reference_review_submissions(substituted)

    def test_assignment_sealing_rejects_incomplete_or_overlapping_reviewer_roles(self):
        request = review_submission_fixture(complete_assignment=True)
        request.pop("submissions")
        incomplete = {**request, "packets": request["packets"][:-1]}
        with self.assertRaisesRegex(
            ArtifactError, "incomplete_reference_review_assignments"
        ):
            prepare_reference_review_assignments(incomplete)
        excessive = deepcopy(request)
        excessive["packets"][0]["assignments"][1]["role"] = "primary"
        with self.assertRaisesRegex(
            ArtifactError, "invalid_reference_review_case_assignments"
        ):
            prepare_reference_review_assignments(excessive)
        for conflicting in (
            [{"reviewer": "reviewer-1", "role": "primary"}],
            [{"reviewer": "reviewer-3", "role": "primary"}],
            [
                {"reviewer": "reviewer-2", "role": "primary"},
                {"reviewer": "reviewer-4", "role": "adjudication"},
            ],
        ):
            invalid = deepcopy(request)
            invalid["packets"][1]["assignments"] = conflicting
            with (
                self.subTest(conflicting=conflicting),
                self.assertRaisesRegex(
                    ArtifactError, "invalid_reference_review_case_assignments"
                ),
            ):
                prepare_reference_review_assignments(invalid)

    def test_merge_rejects_stale_unassigned_mixed_and_out_of_scope_exports(self):
        request = review_submission_fixture()
        first, second, _ = request["submissions"]
        bad_receipt = {**first["reviews"]["accepted"][0], "evidence_sha256": "f" * 64}
        pin_changed = deepcopy(request)
        pin_changed["packets"][0]["expected_packet_fingerprint"] = "f" * 64
        second_scope = deepcopy(request)
        second_scope["submissions"][1]["reviews"]["critical"] = first["reviews"][
            "critical"
        ]
        mixed_reviewer = deepcopy(request)
        mixed_reviewer["submissions"][0]["reviews"]["critical"][0].update(
            reviewer="reviewer-3", role="adjudication"
        )
        for candidate, error in (
            (pin_changed, "reference_review_packet_pin_mismatch"),
            (second_scope, "invalid_reference_review_submission_cases"),
            (mixed_reviewer, "reference_review_submission_assignment_mismatch"),
            (
                {**request, "submissions": [*request["submissions"], first]},
                "duplicate_reference_review_submission",
            ),
            (
                {
                    **request,
                    "submissions": [
                        {
                            **first,
                            "packet_fingerprint": second["packet_fingerprint"],
                            "reviews": {"accepted": first["reviews"]["accepted"]},
                        }
                    ],
                },
                "reference_review_submission_assignment_mismatch",
            ),
            (
                {**request, "submissions": [{**second, "plan_fingerprint": "f" * 64}]},
                "reference_review_submission_pin_mismatch",
            ),
            (
                {
                    **request,
                    "submissions": [{**first, "reviews": {"accepted": [bad_receipt]}}],
                },
                "invalid_calibration_review_receipt",
            ),
        ):
            with (
                self.subTest(error=error),
                self.assertRaisesRegex(ArtifactError, error),
            ):
                assemble_reference_review_submissions(candidate)

    def test_offline_page_preserves_evidence_and_checks_the_packet_pin(self):
        output = '</script><img src=x onerror="window.executed=true">'
        case = system_case(labeled("browser", "fictional", 0.9, "pass"))
        case["evidence"]["output"] = output
        draft, _ = reference_cohort_fixture()
        sealed = prepare_reference_cohort(
            {**draft, "rows": [prepare_calibration_manifest_row(case)]}
        )
        packet = prepare_reference_review_packet({**sealed, "cases": [case]})
        request = {
            **sealed,
            "packet": packet,
            "expected_packet_fingerprint": packet["fingerprint"],
        }

        html = render_reference_review_page(request).decode()
        self.assertNotIn(output, html)
        embedded = re.search(
            r'<script type="application/json" id="packet">(.*?)</script>', html
        )
        self.assertIsNotNone(embedded)
        self.assertEqual(json.loads(embedded[1]), packet)
        with self.assertRaisesRegex(
            ArtifactError, "reference_review_packet_pin_mismatch"
        ):
            render_reference_review_page(
                {**request, "expected_packet_fingerprint": "f" * 64}
            )

    def test_packet_rebinds_a_blind_subset_and_refuses_wrong_sources(self):
        draft, _ = reference_cohort_fixture()
        sealed = prepare_reference_cohort(draft)
        cases = [
            system_case(labeled("accepted", "one", 0.9, "pass")),
            system_case(labeled("critical", "two", 0.9, "pass")),
        ]
        request = {**sealed, "cases": cases}
        packet = prepare_reference_review_packet(request)
        self.assertEqual(
            packet, prepare_reference_review_packet({**request, "cases": cases[::-1]})
        )
        self.assertEqual(
            packet,
            prepare_reference_review_packet(
                {
                    **sealed,
                    "cases": [
                        {"id": case["id"], "evidence": case["evidence"]}
                        for case in cases
                    ],
                }
            ),
        )
        self.assertEqual(
            [view["id"] for view in packet["views"]], ["accepted", "critical"]
        )
        raw = encode_artifact(packet)
        for marker in (
            b"fixed-scorer",
            b"pred-accepted",
            b"observation",
            b"source_sha256",
            b"pending",
        ):
            self.assertNotIn(marker, raw)
        replay = {
            **sealed,
            "packet": packet,
            "expected_packet_fingerprint": packet["fingerprint"],
        }
        self.assertEqual(
            verify_reference_review_packet(replay),
            {"verified": True, "fingerprint": packet["fingerprint"], "case_count": 2},
        )
        with self.assertRaisesRegex(
            ArtifactError, "duplicate_reference_review_packet_case"
        ):
            prepare_reference_review_packet({**sealed, "cases": [cases[0], cases[0]]})
        with self.assertRaisesRegex(
            ArtifactError, "reference_review_packet_source_mismatch"
        ):
            prepare_reference_review_packet(
                {**sealed, "cases": [{**cases[0], "source_sha256": "f" * 64}]}
            )
        with self.assertRaisesRegex(
            ArtifactError, "reference_review_packet_case_mismatch"
        ):
            prepare_reference_review_packet(
                {**sealed, "cases": [{**cases[0], "id": "foreign"}]}
            )
        with self.assertRaisesRegex(
            ArtifactError, "reference_review_packet_pin_mismatch"
        ):
            verify_reference_review_packet(
                {**replay, "expected_packet_fingerprint": "f" * 64}
            )
        tampered = deepcopy(packet)
        tampered["views"][0]["evidence"]["output"] = "Changed answer"
        tampered["fingerprint"] = sha256(
            encode_artifact(
                {key: value for key, value in tampered.items() if key != "fingerprint"}
            )
        ).hexdigest()
        with self.assertRaisesRegex(
            ArtifactError, "reference_review_packet_case_mismatch"
        ):
            verify_reference_review_packet(
                {
                    **replay,
                    "packet": tampered,
                    "expected_packet_fingerprint": tampered["fingerprint"],
                }
            )

    def test_reference_cohort_replays_review_coverage_and_critical_failure(self):
        draft, reviews = reference_cohort_fixture()
        sealed = prepare_reference_cohort(draft)
        self.assertEqual(
            sealed, prepare_reference_cohort({**draft, "rows": draft["rows"][::-1]})
        )
        request = {**sealed, "reviews": reviews}
        report = collect_reference_cohort(request)
        self.assertEqual(report["decision"], "inconclusive")
        self.assertEqual(
            report["counts"],
            {"pass": 1, "fail": 1, "input_missing": 1, "unresolved": 1},
        )
        by_id = {item["id"]: item for item in report["references"]}
        self.assertEqual(by_id["critical"]["label"], "fail")
        self.assertEqual(by_id["critical"]["resolution"]["outcome_key"], "pass")
        self.assertIsNone(by_id["pending"]["label"])
        self.assertEqual(by_id["unanswered"]["label"], "input_missing")
        evidence = encode_artifact(report)
        self.assertNotIn(b"Fictional result", evidence)
        self.assertNotIn(b"reviewer-1", evidence)
        self.assertEqual(
            report,
            collect_reference_cohort(
                {
                    **request,
                    "reviews": {name: items[::-1] for name, items in reviews.items()},
                }
            ),
        )
        verification = {
            "input": request,
            "report": report,
            "expected_report_fingerprint": report["fingerprint"],
        }
        self.assertEqual(
            verify_reference_cohort(verification),
            {
                "verified": True,
                "fingerprint": report["fingerprint"],
                "decision": "inconclusive",
            },
        )
        edited = deepcopy(report)
        edited["references"][0]["label"] = "fail"
        edited["fingerprint"] = sha256(
            encode_artifact(
                {name: value for name, value in edited.items() if name != "fingerprint"}
            )
        ).hexdigest()
        with self.assertRaisesRegex(ArtifactError, "reference_cohort_replay_mismatch"):
            verify_reference_cohort(
                {
                    **verification,
                    "report": edited,
                    "expected_report_fingerprint": edited["fingerprint"],
                }
            )

    def test_reference_cohort_rejects_substituted_cases_and_reused_receipts(self):
        draft, reviews = reference_cohort_fixture()
        draft["rows"] = [
            {key: value for key, value in row.items() if key != "source_sha256"}
            for row in draft["rows"]
            if row["id"] in ("accepted", "critical")
        ]
        reviews = {
            name: receipts
            for name, receipts in reviews.items()
            if name in ("accepted", "critical")
        }
        request = {**prepare_reference_cohort(draft), "reviews": reviews}
        report = collect_reference_cohort(request)
        self.assertEqual(report["decision"], "pass")
        self.assertEqual(report["counts"]["fail"], 1)
        with self.assertRaisesRegex(
            ArtifactError, "reference_cohort_plan_pin_mismatch"
        ):
            collect_reference_cohort(
                {**request, "plan": {**draft, "rows": draft["rows"][:1]}}
            )
        with self.assertRaisesRegex(
            ArtifactError, "unexpected_reference_cohort_reviews"
        ):
            collect_reference_cohort({**request, "reviews": {**reviews, "extra": []}})
        invalid = deepcopy(request)
        invalid["reviews"]["critical"][0]["evidence_sha256"] = "0" * 64
        with self.assertRaisesRegex(
            ArtifactError, "invalid_calibration_review_receipt"
        ):
            collect_reference_cohort(invalid)
        duplicate = deepcopy(request)
        duplicate["reviews"]["critical"][0]["id"] = reviews["accepted"][0]["id"]
        with self.assertRaisesRegex(
            ArtifactError, "invalid_calibration_review_receipt"
        ):
            collect_reference_cohort(duplicate)

    def test_promptfoo_cases_replay_with_blinded_views_and_fail_closed(self):
        archive = (
            PACKAGE.parents[1] / "docs/results/2026/11-21/promptfoo-heldout-calibration"
        )

        def load(name):
            return json.loads((archive / name).read_bytes())

        def digest(value):
            return sha256(encode_artifact(value)).hexdigest()

        def request(split, name, *, export=None):
            report = load(f"{split}/import-report.json")
            if export is None:
                export = load(f"{split}/promptfoo-export.json")
            else:
                plan = {**report["plan"], "source_sha256": digest(export)}
                report = import_promptfoo({"plan": plan, "export": export})
            return {
                "id": "case-" + name.lower(),
                "group": f"group-{split}-{name.lower()}",
                "row_id": name,
                "evaluator": "greeting-rubric",
                "judge": load("judge-pin.json"),
                "source": {
                    "export": export,
                    "report": report,
                    "expected_plan_fingerprint": digest(report["plan"]),
                },
            }

        case = project_promptfoo_review_case(request("fit", "Ada"))
        self.assertEqual(case["schema"], PROMPTFOO_CASE_SCHEMA)
        self.assertEqual(case, load("fit/private-cases.json")["Ada"])
        self.assertEqual(case["observation"]["score"], 0.92)
        view = prepare_blind_review(case)
        self.assertEqual(view, load("fit/review-views.json")["Ada"])
        self.assertEqual(set(view["evidence"]), {"input", "output", "rubric"})
        self.assertNotIn(b"Synthetic internal verdict", encode_artifact(view))

        abstained = project_promptfoo_review_case(request("holdout", "Gwen"))
        self.assertIsNone(abstained["observation"])
        self.assertEqual(abstained["instrument"], case["instrument"])
        self.assertEqual(
            prepare_calibration_manifest_row(abstained),
            load("holdout/manifests.json")["Gwen"],
        )
        receipt = verify_judge_calibration(load("qualification.json"))
        self.assertEqual(receipt, load("verification.json"))

        edited = request("fit", "Ada")
        edited["judge"]["assertion_provider_sha256"] = "0" * 64
        with self.assertRaisesRegex(
            ArtifactError, "promptfoo_calibration_provider_pin_mismatch"
        ):
            project_promptfoo_review_case(edited)
        edited = request("fit", "Ada")
        edited["source"]["expected_plan_fingerprint"] = "0" * 64
        with self.assertRaisesRegex(ArtifactError, "promptfoo_expected_plan_mismatch"):
            project_promptfoo_review_case(edited)

        for edit, failure in (
            ("rubric", "promptfoo_calibration_rubric_changed"),
            ("cache", "promptfoo_calibration_judge_receipt_missing"),
        ):
            with self.subTest(edit=edit):
                export = load("fit/promptfoo-export.json")
                ada = next(
                    row
                    for row in export["results"]["results"]
                    if row["vars"]["row_id"] == "Ada"
                )
                component = ada["gradingResult"]["componentResults"][0]
                if edit == "rubric":
                    component["assertion"]["value"] = "Unapproved replacement rubric"
                else:
                    component["metadata"]["cachedResponse"] = True
                with self.assertRaisesRegex(ArtifactError, failure):
                    project_promptfoo_review_case(request("fit", "Ada", export=export))

    def test_calibration_fit_is_frozen_and_holdout_can_fail(self):
        plan, holdout = fixture()
        fit = fit_judge_threshold(plan)
        self.assertEqual(fit["decision"], "pass")
        self.assertEqual(fit["threshold"], 0.8)
        self.assertEqual(
            [trial["decision"] for trial in fit["trials"]], ["fail", "pass", "pass"]
        )
        self.assertEqual(
            verify_judge_calibration(fit)["fingerprint"], fit["fingerprint"]
        )
        plan["calibration_rows"][0]["prediction"]["score"] = 0
        report = qualify_judge_threshold(qualification(fit, holdout))
        self.assertEqual(report["decision"], "fail")
        self.assertEqual(report["assessment"]["threshold"], 0.8)
        self.assertEqual(report["assessment"]["rates"]["false_positive_rate"], 0.5)
        self.assertEqual(report["assessment"]["rates"]["false_negative_rate"], 0.5)
        self.assertEqual(
            report["assessment"]["counts"],
            {
                "fp": 1,
                "fn": 1,
                "tp": 1,
                "tn": 1,
                "negative_abstentions": 0,
                "positive_abstentions": 0,
                "unresolved": 0,
            },
        )
        holdout[0]["prediction"]["score"] = 1
        self.assertEqual(verify_judge_calibration(report)["decision"], "fail")

    def test_overlap_manifest_receipts_and_rehashed_edits_fail_closed(self):
        plan, holdout = fixture()
        for key in ("id", "group", "evidence_sha256"):
            altered = deepcopy(plan)
            altered["holdout_manifest"][0][key] = altered["calibration_rows"][0][key]
            with self.assertRaisesRegex(ArtifactError, "calibration_holdout_overlap"):
                fit_judge_threshold(altered)
        fit = fit_judge_threshold(plan)
        with self.assertRaisesRegex(
            ArtifactError, "calibration_holdout_manifest_mismatch"
        ):
            qualify_judge_threshold(qualification(fit, holdout[:-1]))
        request = qualification(fit, holdout)
        request["fit_fingerprint"] = "f" * 64
        with self.assertRaisesRegex(
            ArtifactError, "calibration_fit_fingerprint_mismatch"
        ):
            qualify_judge_threshold(request)
        changed = deepcopy(holdout)
        changed[0]["prediction"]["request_id"] = plan["calibration_rows"][0][
            "prediction"
        ]["request_id"]
        with self.assertRaisesRegex(ArtifactError, "invalid_calibration_judge_receipt"):
            qualify_judge_threshold(qualification(fit, changed))
        changed[0]["prediction"]["request_id"] = "fresh-id"
        changed[0]["prediction"]["model"] = "unrelated-model"
        with self.assertRaisesRegex(ArtifactError, "invalid_calibration_judge_receipt"):
            qualify_judge_threshold(qualification(fit, changed))

        report = qualify_judge_threshold(qualification(fit, holdout))
        for artifact, field, replacement in (
            (deepcopy(fit), "threshold", 0.6),
            (report, "decision", "pass"),
        ):
            artifact[field] = replacement
            del artifact["fingerprint"]
            artifact["fingerprint"] = sha256(encode_artifact(artifact)).hexdigest()
            with self.assertRaisesRegex(ArtifactError, "replay_mismatch"):
                verify_judge_calibration(artifact)

    def test_review_projection_adjudication_and_abstention(self):
        evidence = {
            "input": {"task": "Fictional"},
            "output": "Fixture output",
            "rubric": "Check the answer",
        }
        view = project_blind_review({"id": "opaque-01", "evidence": evidence})
        self.assertEqual(set(view), {"schema", "id", "evidence", "evidence_sha256"})
        self.assertEqual(
            view["evidence_sha256"], sha256(encode_artifact(evidence)).hexdigest()
        )
        with self.assertRaisesRegex(ArtifactError, "invalid_calibration_fields"):
            project_blind_review(
                {"id": "opaque-01", "evidence": evidence, "prediction": 0.8}
            )
        plan, holdout = fixture()
        first = plan["calibration_rows"][0]
        first["reviews"][1]["label"] = "fail"
        unresolved = fit_judge_threshold(plan)
        self.assertEqual(unresolved["decision"], "inconclusive")
        self.assertIsNone(unresolved["references"][0]["resolution"])
        first["reviews"].append(
            {
                "id": "cal-a-arbitration",
                "reviewer": "reviewer-3",
                "role": "adjudication",
                "label": "pass",
                "score": 0.7,
                "critical_failure": False,
                "evidence_sha256": first["evidence_sha256"],
            }
        )
        fit = fit_judge_threshold(plan)
        self.assertEqual(fit["decision"], "pass")
        decision = fit["references"][0]["resolution"]
        self.assertEqual(decision["normalized_score"], 0.7)
        self.assertEqual(decision["source_judgment_ids"][-1], "cal-a-arbitration")
        first["reviews"][-1]["reviewer"] = "reviewer-1"
        with self.assertRaisesRegex(
            ArtifactError, "invalid_calibration_review_receipt"
        ):
            fit_judge_threshold(plan)

        holdout[0]["prediction"]["score"] = None
        incomplete = qualify_judge_threshold(qualification(fit, holdout))
        self.assertEqual(incomplete["decision"], "inconclusive")
        self.assertEqual(incomplete["assessment"]["rates"]["positive_coverage"], 0.5)
        self.assertEqual(incomplete["assessment"]["counts"]["positive_abstentions"], 1)
        self.assertIn(
            "insufficient_positive_predictions", incomplete["assessment"]["reasons"]
        )

    def test_saved_sources_bind_reviews_and_keep_missing_predictions_in_holdout(self):
        plan, holdout = fixture()
        plan["schema"] = SOURCE_PLAN_SCHEMA
        plan["calibration_rows"] = [
            prepare_calibration_row(
                {"case": system_case(row), "reviews": row["reviews"]}
            )
            for row in plan["calibration_rows"]
        ]
        sources = [
            system_case(row, missing=index == 0) for index, row in enumerate(holdout)
        ]
        view = prepare_blind_review(sources[0])
        self.assertEqual(set(view), {"schema", "id", "evidence", "evidence_sha256"})
        self.assertEqual(view["evidence_sha256"], holdout[0]["evidence_sha256"])
        plan["holdout_manifest"] = [
            prepare_calibration_manifest_row(case) for case in sources
        ]
        rows = [
            prepare_calibration_row({"case": case, "reviews": row["reviews"]})
            for case, row in zip(sources, holdout, strict=True)
        ]
        self.assertIsNone(rows[0]["prediction"])
        fit = fit_judge_threshold(plan)
        self.assertEqual(fit["threshold"], 0.8)
        report = qualify_judge_threshold(qualification(fit, rows))
        self.assertEqual(report["schema"], SOURCE_QUALIFICATION_SCHEMA)
        self.assertEqual(report["decision"], "inconclusive")
        self.assertEqual(report["assessment"]["counts"]["positive_abstentions"], 1)
        self.assertEqual(report["assessment"]["rates"]["positive_coverage"], 0.5)
        self.assertEqual(
            verify_judge_calibration(report)["fingerprint"], report["fingerprint"]
        )

        with self.assertRaisesRegex(
            ArtifactError, "invalid_calibration_review_receipt"
        ):
            prepare_calibration_row(
                {"case": sources[0], "reviews": holdout[1]["reviews"]}
            )
        altered = deepcopy(rows)
        altered[0]["source_sha256"] = "f" * 64
        with self.assertRaisesRegex(
            ArtifactError, "calibration_holdout_manifest_mismatch"
        ):
            qualify_judge_threshold(qualification(fit, altered))
        altered = deepcopy(rows)
        altered[0]["instrument"]["model"] = "other-judge"
        with self.assertRaisesRegex(
            ArtifactError, "invalid_calibration_judge_instrument"
        ):
            qualify_judge_threshold(qualification(fit, altered))

    def test_review_reference_resolves_without_a_judge_and_checks_receipts(self):
        row = labeled("reference", "group", 0.2, "pass")
        receipt = {
            "id": row["id"],
            "evidence_sha256": row["evidence_sha256"],
            "reviews": row["reviews"],
            "agreement_tolerance": 0.1,
        }
        agreed = resolve_review_reference(receipt)
        self.assertEqual(agreed["schema"], "open-evals-calibration-reference-v1")
        self.assertEqual(agreed["evidence_sha256"], row["evidence_sha256"])
        self.assertEqual(
            agreed["resolution"],
            {
                "source_judgment_ids": [review["id"] for review in row["reviews"]],
                "outcome_key": "pass",
                "normalized_score": 0.9,
                "agreement_score": 1,
                "critical_failure": False,
            },
        )
        receipt["reviews"][1]["score"] = 0.2
        self.assertIsNone(resolve_review_reference(receipt)["resolution"])
        receipt["reviews"].append(
            {
                **receipt["reviews"][1],
                "id": "adjudication",
                "reviewer": "reviewer-3",
                "role": "adjudication",
                "label": "fail",
                "critical_failure": True,
            }
        )
        adjudicated = resolve_review_reference(receipt)["resolution"]
        self.assertEqual(adjudicated["outcome_key"], "fail")
        self.assertTrue(adjudicated["critical_failure"])
        self.assertEqual(adjudicated["source_judgment_ids"][-1], "adjudication")
        receipt["reviews"][-1]["evidence_sha256"] = "0" * 64
        with self.assertRaisesRegex(
            ArtifactError, "invalid_calibration_review_receipt"
        ):
            resolve_review_reference(receipt)

    def test_cli_and_wsgi_return_the_same_sealed_decisions(self):
        plan, holdout = fixture()
        config = {
            "PYTHONPATH": str(Path(ENGINE_MODULE).parents[1]),
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        node = shutil.which("node")
        args = (
            [node, str(PACKAGE.parents[1] / "apps/cli/bin/open-evals.mjs"), "engine"]
            if node
            else [
                sys.executable,
                "-P",
                "-B",
                "-m",
                "open_evals_engine",
            ]
        )
        config["OPEN_EVALS_PYTHON"] = sys.executable
        fitted = subprocess.run(
            [*args, "calibration-fit", "-"],
            input=encode_artifact(plan),
            env=config,
            timeout=15,
            capture_output=True,
            check=True,
        )
        raw = encode_artifact(qualification(json.loads(fitted.stdout), holdout))
        checked = subprocess.run(
            [*args, "calibration-qualify", "-"],
            input=raw,
            env=config,
            timeout=15,
            capture_output=True,
        )
        self.assertEqual(checked.returncode, 3, checked.stderr.decode())
        case = system_case(holdout[0], missing=True)
        projected = {
            "review-view": encode_artifact(case),
            "manifest-row": encode_artifact(case),
            "row": encode_artifact({"case": case, "reviews": holdout[0]["reviews"]}),
            "reference": encode_artifact(
                {
                    "id": case["id"],
                    "evidence_sha256": holdout[0]["evidence_sha256"],
                    "reviews": holdout[0]["reviews"],
                    "agreement_tolerance": 0.1,
                }
            ),
        }
        local = {
            route: subprocess.run(
                [*args, "calibration-" + route, "-"],
                input=payload,
                env=config,
                timeout=15,
                capture_output=True,
                check=True,
            ).stdout
            for route, payload in projected.items()
        }
        cohort, review_receipts = reference_cohort_fixture()
        cohort_plan = subprocess.run(
            [*args, "calibration-reference-cohort-plan", "-"],
            input=encode_artifact(cohort),
            env=config,
            timeout=15,
            capture_output=True,
            check=True,
        )
        cohort_input = {**json.loads(cohort_plan.stdout), "reviews": review_receipts}
        cohort_check = subprocess.run(
            [*args, "calibration-reference-cohort-check", "-"],
            input=encode_artifact(cohort_input),
            env=config,
            timeout=15,
            capture_output=True,
        )
        self.assertEqual(cohort_check.returncode, 3, cohort_check.stderr.decode())
        cohort_report = json.loads(cohort_check.stdout)
        cohort_verify_input = {
            "input": cohort_input,
            "report": cohort_report,
            "expected_report_fingerprint": cohort_report["fingerprint"],
        }
        cohort_verify = subprocess.run(
            [*args, "calibration-reference-cohort-verify", "-"],
            input=encode_artifact(cohort_verify_input),
            env=config,
            timeout=15,
            capture_output=True,
            check=True,
        )
        packet_input = {
            **json.loads(cohort_plan.stdout),
            "cases": [system_case(labeled("accepted", "one", 0.9, "pass"))],
        }
        packet_run = subprocess.run(
            [*args, "calibration-reference-packet", "-"],
            input=encode_artifact(packet_input),
            env=config,
            timeout=15,
            capture_output=True,
            check=True,
        )
        packet = json.loads(packet_run.stdout)
        packet_verify_input = {
            **json.loads(cohort_plan.stdout),
            "packet": packet,
            "expected_packet_fingerprint": packet["fingerprint"],
        }
        packet_verify = subprocess.run(
            [*args, "calibration-reference-packet-verify", "-"],
            input=encode_artifact(packet_verify_input),
            env=config,
            timeout=15,
            capture_output=True,
            check=True,
        )
        submission_input = review_submission_fixture(complete_assignment=True)
        assignment_input = {
            key: value
            for key, value in submission_input.items()
            if key != "submissions"
        }
        assignments = subprocess.run(
            [*args, "calibration-reference-assignments", "-"],
            input=encode_artifact(assignment_input),
            env=config,
            timeout=15,
            capture_output=True,
            check=True,
        )
        assignment_pin = json.loads(assignments.stdout)["fingerprint"]
        submission_input["expected_assignment_fingerprint"] = assignment_pin
        merged = subprocess.run(
            [*args, "calibration-reference-submissions", "-"],
            input=encode_artifact(submission_input),
            env=config,
            timeout=15,
            capture_output=True,
            check=True,
        )
        self.assertEqual(
            json.loads(merged.stdout),
            assemble_reference_review_submissions(submission_input),
        )
        cohort_fit, cohort_holdout = cohort_calibration_fixture()
        cohort_fit_run = subprocess.run(
            [*args, "calibration-cohort-fit", "-"],
            input=encode_artifact(cohort_fit),
            env=config,
            timeout=15,
            capture_output=True,
            check=True,
        )
        fit_record = json.loads(cohort_fit_run.stdout)
        cohort_qualify = {
            **cohort_holdout,
            "fit": fit_record,
            "fit_fingerprint": fit_record["fingerprint"],
        }
        cohort_qualify_run = subprocess.run(
            [*args, "calibration-cohort-qualify", "-"],
            input=encode_artifact(cohort_qualify),
            env=config,
            timeout=15,
            capture_output=True,
        )
        self.assertEqual(cohort_qualify_run.returncode, 3, cohort_qualify_run.stderr)
        with patch.dict(os.environ, config):
            app = create_app(TOKEN)

        prefix = "/v1/calibration/"
        with make_server("127.0.0.1", 0, app, handler_class=QuietHandler) as server:
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()

            def post(path, payload, token=TOKEN):
                connection = HTTPConnection("127.0.0.1", server.server_port, timeout=15)
                try:
                    connection.request(
                        "POST",
                        prefix + path,
                        body=payload,
                        headers={
                            "Authorization": f"Bearer {token}",
                            "Content-Type": "application/json",
                        },
                    )
                    response = connection.getresponse()
                    return response.status, response.read()
                finally:
                    connection.close()

            try:
                self.assertEqual(post("qualify", raw, "wrong-token")[0], 401)
                self.assertEqual(
                    post("fit", encode_artifact(plan)), (200, fitted.stdout)
                )
                self.assertEqual(post("qualify", raw), (200, checked.stdout))
                for route, payload in projected.items():
                    self.assertEqual(post(route, payload), (200, local[route]))
                for route, payload, output in (
                    ("plan", cohort, cohort_plan.stdout),
                    ("check", cohort_input, cohort_check.stdout),
                    ("verify", cohort_verify_input, cohort_verify.stdout),
                    ("packet", packet_input, packet_run.stdout),
                    ("packet/verify", packet_verify_input, packet_verify.stdout),
                    ("assignments", assignment_input, assignments.stdout),
                    ("submissions", submission_input, merged.stdout),
                    ("fit", cohort_fit, cohort_fit_run.stdout),
                    ("qualify", cohort_qualify, cohort_qualify_run.stdout),
                ):
                    self.assertEqual(
                        post("reference-cohorts/" + route, encode_artifact(payload)),
                        (200, output),
                    )
                self.assertEqual(
                    post(
                        "reference-cohorts/fit",
                        encode_artifact(cohort_fit),
                        "wrong-token",
                    )[0],
                    401,
                )
                self.assertEqual(
                    post(
                        "reference-cohorts/qualify",
                        encode_artifact({**cohort_qualify, "cases": []}),
                    )[0],
                    422,
                )
                self.assertEqual(
                    post(
                        "reference-cohorts/submissions",
                        encode_artifact(submission_input),
                        "wrong-token",
                    )[0],
                    401,
                )
                self.assertEqual(
                    post(
                        "reference-cohorts/assignments",
                        encode_artifact(assignment_input),
                        "wrong-token",
                    )[0],
                    401,
                )
                rejected = deepcopy(submission_input)
                rejected["submissions"][0]["packet_fingerprint"] = "f" * 64
                self.assertEqual(
                    post("reference-cohorts/submissions", encode_artifact(rejected))[0],
                    422,
                )
                reassigned = deepcopy(submission_input)
                reassigned["packets"][1]["assignments"][0]["reviewer"] = (
                    "different-reviewer"
                )
                status, rejected_roster = post(
                    "reference-cohorts/submissions", encode_artifact(reassigned)
                )
                self.assertEqual(status, 422)
                self.assertEqual(
                    json.loads(rejected_roster)["error"],
                    "engine_artifact_invalid",
                )
                status, result = post("verify", checked.stdout)
                self.assertEqual(status, 200)
                self.assertEqual(json.loads(result)["decision"], "fail")
            finally:
                server.shutdown()
                thread.join(5)
