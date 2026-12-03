"""Verify row review against the release decision and both public transports."""

import subprocess
import sys
import unittest
from copy import deepcopy
from threading import Thread
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from wsgiref.simple_server import make_server

from open_evals_engine.artifacts import ArtifactError, encode_artifact, execute_plan
from open_evals_engine.comparison.matrix_review import review_release_matrix
from open_evals_engine.comparison.release import compare_release_sources
from open_evals_engine.worker_api import create_app
from test_artifacts import TOKEN, QuietHandler
from test_release_sources import native_request


class ReleaseMatrixReviewTests(unittest.TestCase):
    def test_pages_preserve_the_release_decision_and_hide_case_content(self):
        request = native_request()
        comparison = compare_release_sources(request)
        first = review_release_matrix({**request, "page": {"offset": 0, "limit": 2}})
        second = review_release_matrix({**request, "page": {"offset": 2, "limit": 2}})
        self.assertEqual(first["comparison_fingerprint"], comparison["fingerprint"])
        self.assertEqual(first["decision"], "fail")
        self.assertEqual(first["counts"], second["counts"])
        self.assertEqual(first["counts"]["critical_regressions"], 1)
        self.assertEqual(first["total_cells"], 4)
        self.assertEqual(first["next_offset"], 2)
        self.assertIsNone(second["next_offset"])
        flip = first["cells"][0]
        self.assertEqual(
            (flip["row_id"], flip["evaluator"]), ("confirmation-1", "read-only")
        )
        self.assertEqual(flip["transition"], "regression")
        self.assertTrue(flip["critical"])
        self.assertEqual(flip["baseline"], {"score": 100.0, "passed": True})
        self.assertEqual(flip["candidate"], {"score": 0.0, "passed": False})
        self.assertNotEqual(first["fingerprint"], second["fingerprint"])
        for marker in (
            b"Is the arrival confirmed?",
            b"Arrival confirmed",
            b"send_message",
        ):
            self.assertNotIn(marker, encode_artifact(first))

    def test_filters_the_whole_matrix_before_paging(self):
        request = native_request()
        candidate = deepcopy(request["sources"]["candidate"]["plan"])
        candidate["rows"][1]["output"] = "unrelated text"
        artifact = execute_plan(candidate)
        request["sources"]["candidate"] = artifact
        request["plan"]["candidate"]["result_fingerprint"] = artifact["fingerprint"]
        page = {"offset": 0, "limit": 1}
        unfiltered = review_release_matrix({**request, "page": page})
        first = review_release_matrix(
            {**request, "page": {**page, "filter": "regressions"}}
        )
        last = review_release_matrix(
            {**request, "page": {**page, "offset": 1, "filter": "regressions"}}
        )
        critical = review_release_matrix(
            {**request, "page": {**page, "filter": "critical_regressions"}}
        )
        for report in (first, last, critical):
            self.assertEqual(report["schema"], "open-evals-release-matrix-review-v2")
            for field in (
                "decision",
                "counts",
                "total_cells",
                "comparison_fingerprint",
                "plan_fingerprint",
            ):
                self.assertEqual(report[field], unfiltered[field])
        self.assertEqual(first["matched_cells"], 2)
        self.assertEqual(first["next_offset"], 1)
        self.assertEqual(first["cells"], unfiltered["cells"])
        self.assertEqual(last["matched_cells"], 2)
        self.assertIsNone(last["next_offset"])
        self.assertEqual(last["cells"][0]["row_id"], "confirmation-2")
        self.assertEqual(last["cells"][0]["transition"], "regression")
        self.assertFalse(last["cells"][0]["critical"])
        self.assertEqual(critical["matched_cells"], 1)
        self.assertEqual(critical["cells"], first["cells"])
        self.assertIsNone(critical["next_offset"])
        self.assertNotEqual(critical["fingerprint"], first["fingerprint"])

    def test_empty_filter_and_invalid_filter_or_offset(self):
        request = native_request(critical_regression=False)
        page = {"offset": 0, "limit": 1, "filter": "critical_regressions"}
        empty = review_release_matrix({**request, "page": page})
        self.assertEqual(empty["total_cells"], 4)
        self.assertEqual(empty["matched_cells"], 0)
        self.assertEqual(empty["cells"], [])
        self.assertIsNone(empty["next_offset"])
        with self.assertRaisesRegex(ArtifactError, "offset_out_of_range"):
            review_release_matrix({**request, "page": {**page, "offset": 1}})
        for value in (None, True, ["regressions"], "all", "regression"):
            with (
                self.subTest(filter=value),
                self.assertRaisesRegex(ArtifactError, "invalid_release_matrix_filter"),
            ):
                review_release_matrix({**request, "page": {**page, "filter": value}})

    def test_keeps_an_evaluator_applicable_to_only_one_arm(self):
        request = native_request(critical_regression=False)
        for side in ("baseline", "candidate"):
            plan = deepcopy(request["sources"][side]["plan"])
            plan["evaluators"].append(
                {
                    "name": "structured-answer",
                    "metric_id": "json_valid",
                    "threshold": 100,
                    "applies_when": ["output.answer"],
                }
            )
            plan["rows"][0]["output"] = (
                {"answer": "confirmed"} if side == "baseline" else {}
            )
            restored = execute_plan(plan)
            request["sources"][side] = restored
            request["plan"][side]["result_fingerprint"] = restored["fingerprint"]
        review = review_release_matrix({**request, "page": {"offset": 0, "limit": 20}})
        target = next(
            cell
            for cell in review["cells"]
            if cell["row_id"] == "confirmation-1"
            and cell["evaluator"] == "structured-answer"
        )
        self.assertEqual(review["counts"]["baseline_only"], 1)
        self.assertEqual(target["transition"], "baseline_only")
        self.assertIsNone(target["candidate"])
        self.assertEqual(review["counts"]["regression"], 0)

    def test_rejects_unpinned_source_changed_instrument_and_unbounded_pages(self):
        request = native_request()
        for offset, limit in ((True, 1), (0, 201), (-1, 2), (5, 1)):
            with (
                self.subTest(offset=offset, limit=limit),
                self.assertRaises(ArtifactError),
            ):
                review_release_matrix(
                    {**request, "page": {"offset": offset, "limit": limit}}
                )
        changed = deepcopy(request)
        changed["sources"]["candidate"]["gates"]["eval_set"]["score"] += 1
        with self.assertRaises(ArtifactError):
            review_release_matrix({**changed, "page": {"offset": 0, "limit": 20}})
        candidate = deepcopy(request["sources"]["candidate"]["plan"])
        candidate["evaluators"][0]["threshold"] -= 1
        artifact = execute_plan(candidate)
        request["sources"]["candidate"] = artifact
        request["plan"]["candidate"]["result_fingerprint"] = artifact["fingerprint"]
        with self.assertRaisesRegex(
            ArtifactError, "release_instrument_or_protocol_mismatch"
        ):
            review_release_matrix({**request, "page": {"offset": 0, "limit": 20}})

    def test_cli_and_authenticated_worker_return_identical_review_bytes(self):
        request = {
            **native_request(),
            "page": {"offset": 0, "limit": 3, "filter": "critical_regressions"},
        }
        raw = encode_artifact(request)
        expected = encode_artifact(review_release_matrix(request))
        result = subprocess.run(
            [
                sys.executable,
                "-B",
                "-m",
                "open_evals_engine",
                "release-matrix-review",
                "-",
            ],
            input=raw,
            capture_output=True,
            check=True,
            timeout=15,
        )
        self.assertEqual(result.stdout, expected + b"\n")
        with make_server(
            "127.0.0.1", 0, create_app(TOKEN), handler_class=QuietHandler
        ) as server:
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            url = f"http://127.0.0.1:{server.server_port}/v1/release/matrix/review"
            try:
                with self.assertRaises(HTTPError) as anonymous:
                    urlopen(Request(url, data=raw), timeout=15)
                self.assertEqual(anonymous.exception.code, 401)
                anonymous.exception.close()
                headers = {
                    "Authorization": f"Bearer {TOKEN}",
                    "Content-Type": "application/json",
                }
                with urlopen(
                    Request(url, data=raw, headers=headers), timeout=15
                ) as response:
                    self.assertEqual(response.status, 200)
                    self.assertEqual(response.read(), result.stdout)
            finally:
                server.shutdown()
                thread.join(5)
