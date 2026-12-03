import json
import os
import subprocess
import sys
import unittest
from copy import deepcopy
from http.client import HTTPConnection
from pathlib import Path
from threading import Thread
from unittest.mock import patch
from wsgiref.simple_server import make_server

from open_evals_engine import __file__ as ENGINE_MODULE
from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.calibration.heldout import (
    REFERENCE_COHORT_PLAN_SCHEMA,
    REFERENCE_REVIEW_SUBMISSION_SCHEMA,
    collect_reference_cohort,
    prepare_calibration_manifest_row,
    prepare_reference_cohort,
    prepare_reference_review_assignments,
    prepare_reference_review_packet,
)
from open_evals_engine.calibration.reference_adjudication import (
    collect_reference_adjudication,
    prepare_reference_adjudication,
)
from open_evals_engine.calibration.review_page import render_reference_review_page
from open_evals_engine.worker_api import create_app
from test_heldout_calibration import TOKEN, QuietHandler, labeled, system_case


def submission(packet, reviews):
    return {
        "schema": REFERENCE_REVIEW_SUBMISSION_SCHEMA,
        "plan_fingerprint": packet["plan_fingerprint"],
        "packet_fingerprint": packet["fingerprint"],
        "reviews": reviews,
    }


def primary_fixture():
    ids = ["agreed", "contested", "secondary", "pending", "unassigned"]
    rows = {name: labeled(name, name, 0.9, "pass") for name in ids}
    cases = {name: system_case(row) for name, row in rows.items()}
    rows["contested"]["reviews"][1].update(label="fail", score=0.1)
    rows["secondary"]["reviews"][1]["score"] = 0.5
    rows["unassigned"]["reviews"][1]["critical_failure"] = True

    sealed = prepare_reference_cohort(
        {
            "schema": REFERENCE_COHORT_PLAN_SCHEMA,
            "cohort_id": "sealed-adjudication-fixture",
            "agreement_tolerance": 0.1,
            "rows": list(map(prepare_calibration_manifest_row, cases.values())),
        }
    )

    def packet(ids, assignments):
        result = prepare_reference_review_packet(
            {**sealed, "cases": [cases[name] for name in ids]}
        )
        return {
            "packet": result,
            "expected_packet_fingerprint": result["fingerprint"],
            "assignments": [
                {"reviewer": name, "role": role} for name, role in assignments
            ],
        }

    shared = packet(ids, [("reviewer-1", "primary"), ("reviewer-2", "primary")])
    packets = [
        shared,
        packet(["agreed", "contested", "pending"], [("reviewer-3", "adjudication")]),
        packet(["secondary"], [("reviewer-4", "adjudication")]),
    ]
    issue = {**sealed, "packets": packets}
    return {
        **issue,
        "expected_assignment_fingerprint": prepare_reference_review_assignments(issue)[
            "fingerprint"
        ],
        "submissions": [
            submission(
                shared["packet"],
                {
                    name: [rows[name]["reviews"][index]]
                    for name in ids
                    if index == 0 or name != "pending"
                },
            )
            for index in (0, 1)
        ],
    }


def collection_fixture():
    primary = primary_fixture()
    issued = prepare_reference_adjudication(primary)
    exports = []
    for item in issued["packets"]:
        packet = item["packet"]
        view = packet["views"][0]
        receipt = {
            "id": "adjudication-" + view["id"],
            "reviewer": item["reviewer"],
            "role": "adjudication",
            "label": "fail",
            "score": 0.2,
            "critical_failure": True,
            "evidence_sha256": view["evidence_sha256"],
        }
        exports.append(submission(packet, {view["id"]: [receipt]}))
    return {
        "primary": primary,
        "expected_adjudication_fingerprint": issued["fingerprint"],
        "submissions": exports,
    }, issued


class ReferenceAdjudicationTests(unittest.TestCase):
    def test_only_conflicts_with_assigned_adjudicators_get_blind_packets(self):
        request, issued = collection_fixture()
        self.assertEqual(issued["pending_primary_case_ids"], ["pending"])
        self.assertEqual(issued["unassigned_case_ids"], ["unassigned"])
        self.assertEqual(
            [
                (item["reviewer"], [view["id"] for view in item["packet"]["views"]])
                for item in issued["packets"]
            ],
            [("reviewer-3", ["contested"]), ("reviewer-4", ["secondary"])],
        )
        self.assertNotIn(b"contested-review-1", encode_artifact(issued))
        self.assertNotIn(b"pred-contested", encode_artifact(issued))
        self.assertNotIn(b'"label"', encode_artifact(issued))
        for item in issued["packets"]:
            packet = item["packet"]
            html = render_reference_review_page(
                {
                    **issued["cohort"],
                    "packet": packet,
                    "expected_packet_fingerprint": packet["fingerprint"],
                }
            )
            self.assertIn(b"Fictional result", html)
            self.assertNotIn(b"contested-review-2", html)

        primary = request["primary"]
        reversed_request = {**primary, "submissions": primary["submissions"][::-1]}
        self.assertEqual(prepare_reference_adjudication(reversed_request), issued)
        collected = collect_reference_adjudication(request)
        report = collect_reference_cohort(collected)
        self.assertEqual(
            report["counts"],
            {"pass": 1, "fail": 2, "input_missing": 0, "unresolved": 2},
        )
        self.assertEqual(set(collected), {"plan", "plan_fingerprint", "reviews"})

    def test_adjudication_receipts_cannot_move_to_another_primary_snapshot(self):
        request, issued = collection_fixture()
        altered = deepcopy(request)
        altered["primary"]["submissions"][1]["reviews"]["contested"][0]["score"] = 0.15
        reissued = prepare_reference_adjudication(altered["primary"])
        self.assertNotEqual(reissued["fingerprint"], issued["fingerprint"])
        self.assertNotEqual(
            reissued["packets"][0]["packet"]["fingerprint"],
            issued["packets"][0]["packet"]["fingerprint"],
        )
        with self.assertRaisesRegex(
            ArtifactError, "reference_adjudication_pin_mismatch"
        ):
            collect_reference_adjudication(altered)
        altered["expected_adjudication_fingerprint"] = reissued["fingerprint"]
        with self.assertRaisesRegex(
            ArtifactError, "reference_review_submission_pin_mismatch"
        ):
            collect_reference_adjudication(altered)

    def test_missing_primaries_or_an_unissued_case_cannot_be_adjudicated(self):
        request, _ = collection_fixture()
        altered = deepcopy(request)
        altered["submissions"][0]["reviews"]["agreed"] = altered["submissions"][0][
            "reviews"
        ].pop("contested")
        with self.assertRaisesRegex(
            ArtifactError, "invalid_reference_review_submission_cases"
        ):
            collect_reference_adjudication(altered)
        altered = deepcopy(request)
        altered["submissions"][0]["reviews"]["contested"][0]["reviewer"] = "reviewer-4"
        with self.assertRaisesRegex(
            ArtifactError, "reference_review_submission_assignment_mismatch"
        ):
            collect_reference_adjudication(altered)
        empty_primary = {**request["primary"], "submissions": []}
        empty = prepare_reference_adjudication(empty_primary)
        self.assertIsNone(empty["cohort"])
        self.assertEqual(empty["packets"], [])
        empty_input = {
            **request,
            "primary": empty_primary,
            "expected_adjudication_fingerprint": empty["fingerprint"],
        }
        with self.assertRaisesRegex(
            ArtifactError, "reference_review_submission_pin_mismatch"
        ):
            collect_reference_adjudication(empty_input)
        self.assertEqual(
            collect_reference_adjudication({**empty_input, "submissions": []})[
                "reviews"
            ],
            {},
        )

    def test_primary_snapshot_rejects_early_adjudicator_votes(self):
        request, _ = collection_fixture()
        primary = request["primary"]
        original_packet = primary["packets"][1]["packet"]
        primary["submissions"].append(
            submission(original_packet, request["submissions"][0]["reviews"])
        )
        with self.assertRaisesRegex(
            ArtifactError, "reference_adjudication_requires_primary_submissions"
        ):
            prepare_reference_adjudication(primary)

    def test_cli_and_authenticated_http_replay_both_adjudication_operations(self):
        request, issued = collection_fixture()
        config = {
            "PYTHONPATH": str(Path(ENGINE_MODULE).parents[1]),
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        with patch.dict(os.environ, config):
            app = create_app(TOKEN)
        with make_server("127.0.0.1", 0, app, handler_class=QuietHandler) as server:
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                for operation, value, expected in (
                    ("plan", request["primary"], issued),
                    ("collect", request, collect_reference_adjudication(request)),
                ):
                    raw = encode_artifact(value)
                    output = subprocess.run(
                        [
                            sys.executable,
                            "-B",
                            "-P",
                            "-m",
                            "open_evals_engine",
                            "calibration-reference-adjudication-" + operation,
                            "-",
                        ],
                        input=raw,
                        capture_output=True,
                        check=True,
                        timeout=15,
                        env={**os.environ, **config},
                    ).stdout
                    self.assertEqual(json.loads(output), expected)
                    for credential, expected_status in (
                        (TOKEN, 200),
                        ("bad-token", 401),
                    ):
                        connection = HTTPConnection(
                            "127.0.0.1", server.server_port, timeout=15
                        )
                        try:
                            connection.request(
                                "POST",
                                "/v1/calibration/reference-cohorts/adjudication/"
                                + operation,
                                body=raw,
                                headers={
                                    "Authorization": f"Bearer {credential}",
                                    "Content-Type": "application/json",
                                },
                            )
                            response = connection.getresponse()
                            self.assertEqual(response.status, expected_status)
                            if response.status == 200:
                                self.assertEqual(response.read(), output)
                        finally:
                            connection.close()
            finally:
                server.shutdown()
                thread.join(5)
