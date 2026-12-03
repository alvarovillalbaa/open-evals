"""Coverage and independent-group qualification of paired judge evidence."""

import os
import subprocess
import sys
import unittest
from copy import deepcopy
from hashlib import sha256
from pathlib import Path
from threading import Thread
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from wsgiref.simple_server import WSGIRequestHandler, make_server

from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.calibration.blind_review import (
    CAPTURE_REQUEST_SCHEMA,
    prepare_human_review,
    seal_review_capture,
)
from open_evals_engine.calibration.paired import (
    MIXED_SUITE_PLAN_SCHEMA,
    CalibrationCohortExclusions,
    check_pair_suite,
    prepare_pair_suite,
)
from open_evals_engine.calibration.pairwise_judge import (
    pairwise_judge_manifest,
    prepare_pairwise_judge,
)
from open_evals_engine.calibration.pairwise_qualification import (
    REQUEST_SCHEMA,
    prepare_pairwise_qualification,
    qualify_pairwise_judge,
)
from open_evals_engine.calibration.pairwise_release import (
    prepare_pairwise_release_projection,
    replay_pairwise_release,
)
from open_evals_engine.comparison.release_evidence import (
    MIXED_REQUEST_SCHEMA,
    check_release_evidence,
    prepare_release_evidence,
)
from open_evals_engine.worker_api import create_app

from test_blind_review import CLI, TOKEN, receipt, request_plan
from test_release_evidence import fixture as release_fixture


def fixture(count):
    rows = [f"case-{index}" for index in range(count)]
    sources = []
    for prefix in ("baseline", "candidate"):
        raw = encode_artifact(
            {
                "executed_row_ids": rows,
                "rows": [{"row_id": row, "output": f"{prefix}-{row}"} for row in rows],
            }
        )
        source = seal_review_capture(
            raw,
            expected_result_sha256=sha256(raw).hexdigest(),
            fixture_sha256="4" * 64,
            row_ids=rows,
        )
        sources.append(
            {"capture": source, "expected_fingerprint": source["fingerprint"]}
        )
    review = {
        "schema": CAPTURE_REQUEST_SCHEMA,
        "kind": "pairwise",
        "review_id": "qualification-fixture",
        "row_ids": rows,
        "instructions": "Choose the best answer.",
        "agreement_tolerance": 0.2,
        "blind_seed": "1" * 64,
        "sources": sources,
    }
    return study_fixture(review)


def study_fixture(review):
    rows = review["row_ids"]
    human = prepare_human_review(review)
    scope = {
        "human_plan": human,
        "expected_human_plan_fingerprint": human["fingerprint"],
        "judge": {
            "provider": "openai-decisions",
            "model": "fixture",
            "minimum_confidence": 0.8,
            "input_token_ceiling": 8192,
            "output_token_ceiling": 0,
            "maximum_calls": len(rows) * 2,
        },
    }
    scope["expected_plan_fingerprint"] = prepare_pairwise_judge(scope)["fingerprint"]
    items = {item["row_id"]: item for item in human["items"]}
    labels = {
        row: next(
            label
            for label, pin in item["source_by_label"].items()
            if pin == human["sources"][0]
        )
        for row, item in items.items()
    }
    machine = {}
    for index, job in enumerate(pairwise_judge_manifest(scope)["jobs"]):
        label = labels[job["row_id"]]
        choice = label if job["order"] == "original" else ("B" if label == "A" else "A")
        machine[job["view_id"]] = {
            "schema": "open-evals-pairwise-judge-receipt-v1",
            "job_fingerprint": job["job_fingerprint"],
            "provider": "openai-decisions",
            "model": "fixture",
            "request_id": f"fixture-{index}",
            "choice": choice,
            "confidence": 0.99,
            "comparison_probability": 0.99,
            "input_tokens": 14,
            "output_tokens": 0,
        }
    reviews = {
        item["view"]["id"]: [receipt(item, i, labels[row]) for i in (1, 2)]
        for row, item in items.items()
    }
    return {
        "schema": REQUEST_SCHEMA,
        "study": scope,
        "groups": {row: row for row in rows},
        "policy": {
            "confidence_level": 0.95,
            "minimum_comparable_groups": 32,
            "minimum_comparable_fraction": 0.9,
            "minimum_agreement_lower_bound": 0.8,
            "maximum_position_sensitive_fraction": 0.01,
        },
    }, {**scope, "receipts": machine, "human_reviews": reviews}, review


def run(request, study):
    plan = prepare_pairwise_qualification(request)
    return qualify_pairwise_judge(
        {
            "plan": plan,
            "expected_qualification_fingerprint": plan["fingerprint"],
            "study": study,
        }
    )


def suite_result(request, study, review):
    plan = prepare_pairwise_qualification(request)
    qualify = {"plan": plan, "expected_qualification_fingerprint": plan["fingerprint"], "study": study}
    record = qualify_pairwise_judge(qualify)
    return {
        "record": record,
        "fingerprint": record["fingerprint"],
        "input": qualify,
        "human_review_request": review,
    }


def pairwise_suite(result, target="judge-a"):
    pin = (
        result["expected_projection_fingerprint"]
        if "projection" in result
        else result["input"]["expected_qualification_fingerprint"]
    )
    sealed = prepare_pair_suite(
        {
            "schema": MIXED_SUITE_PLAN_SCHEMA,
            "target": target,
            "checks": {
                "preferences": {
                    "kind": "pairwise-qualification",
                    "plan_fingerprint": pin,
                }
            },
        }
    )
    return {
        "plan": sealed["plan"],
        "plan_fingerprint": sealed["fingerprint"],
        "results": {"preferences": result},
    }


def projection_request(qualification, review):
    return {
        "study": qualification["study"],
        "plan": prepare_pairwise_qualification(qualification),
        "human_review_request": review,
    }


def projected_result(qualification, study, review):
    projection = prepare_pairwise_release_projection(
        projection_request(qualification, review)
    )
    replay = {
        "projection": projection,
        "expected_projection_fingerprint": projection["fingerprint"],
        **{key: study[key] for key in ("receipts", "human_reviews")},
    }
    record = replay_pairwise_release(replay)
    return {**replay, "record": record, "fingerprint": record["fingerprint"]}


class PairwiseQualificationTests(unittest.TestCase):
    def test_consistent_independent_groups_can_qualify(self):
        request, study, _ = fixture(64)
        report = run(request, study)
        self.assertEqual(report["decision"], "qualified")
        self.assertEqual(report["comparable_fraction"], 1)
        self.assertEqual(
            report["group_agreement"],
            {
                "method": "hoeffding",
                "confidence_level": 0.95,
                "estimate": 1.0,
                "lower": 0.830237310532,
                "upper": 1,
                "groups": 64,
            },
        )
        self.assertEqual(run(request, study)["fingerprint"], report["fingerprint"])

    def test_correlated_rows_count_as_one_group(self):
        request, study, _ = fixture(64)
        plan = prepare_pairwise_qualification(request)
        request["groups"] = dict.fromkeys(request["groups"], "same-customer")
        with self.assertRaisesRegex(
            ArtifactError, "pairwise_qualification_insufficient_planned_groups"
        ):
            prepare_pairwise_qualification(request)

        # Previously sealed underpowered designs remain replayable.
        plan["groups"] = request["groups"]
        del plan["fingerprint"]
        plan["fingerprint"] = sha256(encode_artifact(plan)).hexdigest()
        report = qualify_pairwise_judge(
            {
                "plan": plan,
                "expected_qualification_fingerprint": plan["fingerprint"],
                "study": study,
            }
        )
        self.assertEqual(report["comparable_groups"], 1)
        self.assertEqual(report["group_agreement"]["estimate"], 1)
        self.assertEqual(report["group_agreement"]["lower"], 0)
        self.assertEqual(report["decision"], "inconclusive")
        self.assertFalse(report["evidence_checks"]["comparable_groups"])

    def test_planning_uses_the_same_bound_as_qualification(self):
        for groups, decision in ((5, "not_qualified"), (8, "qualified")):
            request, study, review = fixture(groups)
            request["policy"].update(
                minimum_comparable_groups=5, minimum_agreement_lower_bound=0
            )
            plan = prepare_pairwise_qualification(request)
            minimum = 0.392638538091 if groups == 5 else 0.51983860434
            request["policy"]["minimum_agreement_lower_bound"] = 0.5
            if groups == 5:
                with self.assertRaisesRegex(
                    ArtifactError, "pairwise_qualification_agreement_bound_unattainable"
                ):
                    prepare_pairwise_qualification(request)
                plan["policy"] = request["policy"]
                del plan["fingerprint"]
                plan["fingerprint"] = sha256(encode_artifact(plan)).hexdigest()
            else:
                plan = prepare_pairwise_qualification(request)
            report = qualify_pairwise_judge(
                {
                    "plan": plan,
                    "expected_qualification_fingerprint": plan["fingerprint"],
                    "study": study,
                }
            )
            projection = prepare_pairwise_release_projection(
                {
                    "study": request["study"],
                    "plan": plan,
                    "human_review_request": review,
                }
            )
            self.assertEqual(
                replay_pairwise_release(
                    {
                        "projection": projection,
                        "expected_projection_fingerprint": projection["fingerprint"],
                        "receipts": study["receipts"],
                        "human_reviews": study["human_reviews"],
                    }
                ),
                report,
            )
            self.assertEqual(report["group_agreement"]["lower"], minimum)
            self.assertEqual(report["decision"], decision)

        request["policy"]["minimum_agreement_lower_bound"] = minimum
        self.assertEqual(run(request, study)["decision"], "qualified")
        request["policy"]["minimum_agreement_lower_bound"] = minimum + 1e-12
        with self.assertRaisesRegex(
            ArtifactError, "pairwise_qualification_agreement_bound_unattainable"
        ):
            prepare_pairwise_qualification(request)

    def test_impossible_plan_is_rejected_through_cli_and_http(self):
        request, _, _ = fixture(5)
        request["policy"].update(
            minimum_comparable_groups=5, minimum_agreement_lower_bound=0.5
        )
        payload = encode_artifact(request)
        process = subprocess.run(
            ["node", str(CLI), "engine", "pairwise-judge-qualification-plan", "-"],
            input=payload,
            capture_output=True,
            timeout=15,
            env={**os.environ, "OPEN_EVALS_PYTHON": sys.executable},
        )
        self.assertEqual(process.returncode, 2, process.stderr)
        self.assertEqual(process.stdout, b"")
        self.assertIn(
            b"pairwise_qualification_agreement_bound_unattainable", process.stderr
        )

        class Quiet(WSGIRequestHandler):
            def log_message(self, *_args):
                pass

        pin = os.environ.get("OPEN_EVALS_TEST_ENGINE_PIN")
        app = create_app(TOKEN, distribution_pin=Path(pin) if pin else None)
        with make_server("127.0.0.1", 0, app, handler_class=Quiet) as server:
            thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
            thread.start()
            try:
                with self.assertRaises(HTTPError) as rejected:
                    urlopen(
                        Request(
                            f"http://127.0.0.1:{server.server_port}/v1/pairwise-judges/qualification-plan",
                            data=payload,
                            headers={
                                "Authorization": f"Bearer {TOKEN}",
                                "Content-Type": "application/json",
                            },
                        ),
                        timeout=10,
                    )
                with rejected.exception as response:
                    self.assertEqual(response.code, 422)
                    self.assertEqual(
                        response.read(), b'{"error":"engine_artifact_invalid"}'
                    )
            finally:
                server.shutdown()
                thread.join(timeout=2)

    def test_missing_and_order_sensitive_rows_reduce_evidence(self):
        request, study, _ = fixture(4)
        request["groups"].update(
            {
                "case-0": "source-a",
                "case-1": "source-a",
                "case-2": "source-a",
                "case-3": "source-b",
            }
        )
        request["policy"].update(
            {
                "minimum_comparable_groups": 1,
                "minimum_comparable_fraction": 0.5,
                "minimum_agreement_lower_bound": 0.0,
            }
        )
        entries = list(study["receipts"].values())
        entries[-1]["choice"] = entries[-2]["choice"]
        report = run(request, study)
        self.assertEqual(report["comparable_fraction"], 0.75)
        self.assertEqual(report["group_agreement"]["estimate"], 0.5)
        self.assertEqual(report["position_sensitive_fraction"], 0.25)
        self.assertEqual(report["decision"], "not_qualified")
        del study["receipts"][next(iter(study["receipts"]))]
        report = run(request, study)
        self.assertEqual(report["group_agreement"]["estimate"], 0.333333333333)
        self.assertEqual(report["decision"], "inconclusive")
        self.assertFalse(report["evidence_checks"]["machine_complete"])

    def test_pinned_groups_and_policy_cannot_be_exchanged(self):
        request, study, _ = fixture(4)
        request["policy"].update(
            minimum_comparable_groups=4, minimum_agreement_lower_bound=0
        )
        plan = prepare_pairwise_qualification(request)
        altered = deepcopy(plan)
        altered["policy"]["minimum_comparable_fraction"] = 0
        with self.assertRaisesRegex(
            ArtifactError, "pairwise_qualification_plan_pin_mismatch"
        ):
            qualify_pairwise_judge(
                {
                    "plan": altered,
                    "expected_qualification_fingerprint": plan["fingerprint"],
                    "study": study,
                }
            )
        del request["groups"]["case-3"]
        with self.assertRaisesRegex(
            ArtifactError, "pairwise_qualification_group_membership_mismatch"
        ):
            prepare_pairwise_qualification(request)


class PairwiseReleaseTests(unittest.TestCase):
    def test_projection_replays_original_reports_and_omits_text(self):
        qualification, study, review = fixture(64)
        projected = projected_result(qualification, study, review)
        self.assertEqual(projected["record"], run(qualification, study))
        self.assertNotIn(b"Choose the best answer.", encode_artifact(projected))
        self.assertNotIn(b"baseline-case-0", encode_artifact(projected))
        self.assertNotIn(b"candidate-case-0", encode_artifact(projected))
        suite = pairwise_suite(projected)
        self.assertEqual(
            check_pair_suite(suite, allow_full_pairwise=False)["decision"], "pass"
        )

        changed = deepcopy(suite)
        compact = changed["results"]["preferences"]
        compact["projection"]["human"]["items"][0]["source_by_label"] = dict(
            zip(
                ("A", "B"),
                reversed(
                    list(
                        compact["projection"]["human"]["items"][0][
                            "source_by_label"
                        ].values()
                    )
                ),
                strict=True,
            )
        )
        with self.assertRaisesRegex(
            ArtifactError, "pairwise_release_projection_pin_mismatch"
        ):
            check_pair_suite(changed)
        changed = deepcopy(suite)
        receipt = next(iter(changed["results"]["preferences"]["receipts"].values()))
        receipt["job_fingerprint"] = "0" * 64
        with self.assertRaisesRegex(
            ArtifactError, "pairwise_judge_receipt_binding_mismatch"
        ):
            check_pair_suite(changed)
        swapped = deepcopy(review)
        swapped["instructions"] += " Substitute the rubric."
        with self.assertRaisesRegex(
            ArtifactError, "calibration_suite_pairwise_review_source_mismatch"
        ):
            prepare_pairwise_release_projection(
                projection_request(qualification, swapped)
            )
        for excluded in (
            CalibrationCohortExclusions(frozenset({"case-0"}), frozenset()),
            CalibrationCohortExclusions(frozenset(), frozenset({"4" * 64})),
        ):
            with self.assertRaisesRegex(
                ArtifactError, "calibration_release_cohort_overlap"
            ):
                check_pair_suite(suite, excluded=excluded)

        for variant, expected in (
            ("pending", "inconclusive"),
            ("flipped", "not_qualified"),
        ):
            modified = deepcopy(study)
            if variant == "pending":
                modified["receipts"].pop(next(iter(modified["receipts"])))
            else:
                first, second = list(modified["receipts"].values())[:2]
                second["choice"] = first["choice"]
            portable = projected_result(qualification, modified, review)
            self.assertEqual(portable["record"], run(qualification, modified))
            self.assertEqual(portable["record"]["decision"], expected)

    def test_release_requires_replayed_qualification_through_cli_and_http(self):
        qualification, study, review = fixture(64)
        suite = pairwise_suite(suite_result(qualification, study, review))
        draft, inputs = release_fixture()
        draft["schema"] = MIXED_REQUEST_SCHEMA
        draft["comparison_plans"] = {
            target: {"kind": "engine", "plan_fingerprint": pin}
            for target, pin in draft["comparison_plans"].items()
        }
        draft["calibration_plans"]["judge-a"] = suite["plan_fingerprint"]
        inputs.update(prepare_release_evidence(draft))
        inputs["calibrations"]["judge-a"] = suite
        passed = check_release_evidence(inputs)
        self.assertEqual(passed["decision"], "pass")
        self.assertEqual(passed["calibrations"]["judge-a"]["decision"], "pass")
        self.assertEqual(passed["calibrations"]["judge-b"]["decision"], "pass")

        absent = deepcopy(inputs)
        absent["calibrations"]["judge-a"]["results"] = {}
        absent_report = check_release_evidence(absent)
        self.assertEqual(absent_report["decision"], "fail")
        self.assertEqual(
            absent_report["calibrations"]["judge-a"]["decision"], "inconclusive"
        )
        pending = deepcopy(study)
        pending["receipts"].pop(next(iter(pending["receipts"])))
        missing = deepcopy(inputs)
        missing["calibrations"]["judge-a"]["results"]["preferences"] = suite_result(
            qualification, pending, review
        )
        self.assertEqual(check_release_evidence(missing)["decision"], "fail")
        self.assertEqual(
            check_release_evidence(missing)["calibrations"]["judge-a"]["decision"],
            "inconclusive",
        )
        sensitive = deepcopy(study)
        receipts = list(sensitive["receipts"].values())
        receipts[-1]["choice"] = receipts[-2]["choice"]
        failed = deepcopy(inputs)
        failed["calibrations"]["judge-a"]["results"]["preferences"] = suite_result(
            qualification, sensitive, review
        )
        self.assertEqual(
            check_release_evidence(failed)["calibrations"]["judge-a"]["decision"],
            "fail",
        )
        self.assertEqual(check_release_evidence(failed)["decision"], "fail")

        class Quiet(WSGIRequestHandler):
            def log_message(self, *_args):
                pass

        pin = os.environ.get("OPEN_EVALS_TEST_ENGINE_PIN")
        app = create_app(TOKEN, distribution_pin=Path(pin) if pin else None)
        with make_server("127.0.0.1", 0, app, handler_class=Quiet) as server:
            thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
            thread.start()
            try:
                for submitted, exit_status in (
                    (inputs, 0),
                    (absent, 3),
                    (missing, 3),
                    (failed, 3),
                ):
                    payload = encode_artifact(submitted)
                    process = subprocess.run(
                        ["node", str(CLI), "engine", "release-evidence-check", "-"],
                        input=payload,
                        capture_output=True,
                        timeout=15,
                        env={**os.environ, "OPEN_EVALS_PYTHON": sys.executable},
                    )
                    self.assertEqual(process.returncode, exit_status, process.stderr)
                    self.assertEqual(
                        process.stdout,
                        encode_artifact(check_release_evidence(submitted)) + b"\n",
                    )
                    with urlopen(
                        Request(
                            f"http://127.0.0.1:{server.server_port}/v1/release/evidence/check",
                            data=payload,
                            headers={
                                "Authorization": f"Bearer {TOKEN}",
                                "Content-Type": "application/json",
                            },
                        ),
                        timeout=10,
                    ) as response:
                        self.assertEqual(response.status, 200)
                        self.assertEqual(response.read(), process.stdout)
            finally:
                server.shutdown()
                thread.join(timeout=2)

    def test_suite_replays_exact_sources_and_rejects_overlap(self):
        qualification, study, review = fixture(64)
        suite = pairwise_suite(suite_result(qualification, study, review))
        self.assertEqual(check_pair_suite(suite)["decision"], "pass")
        for key, field, value, message in (
            (
                "record",
                "decision",
                "inconclusive",
                "calibration_suite_pairwise_report_mismatch",
            ),
            (
                "human_review_request",
                "blind_seed",
                "5" * 64,
                "calibration_suite_pairwise_review_source_mismatch",
            ),
            (
                "input",
                "expected_qualification_fingerprint",
                "0" * 64,
                "calibration_suite_pairwise_plan_pin_mismatch",
            ),
        ):
            bad = deepcopy(suite)
            bad["results"]["preferences"][key][field] = value
            with (
                self.subTest(field=field),
                self.assertRaisesRegex(ArtifactError, message),
            ):
                check_pair_suite(bad)
        source = review["sources"][0]["capture"]
        for case_ids, pins in (
            ({"case-0"}, set()),
            ({"other-case"}, {source["fingerprint"]}),
            ({"other-case"}, {source["result_sha256"]}),
            ({"other-case"}, {source["fixture_sha256"]}),
        ):
            with (
                self.subTest(pins=pins),
                self.assertRaisesRegex(
                    ArtifactError, "calibration_release_cohort_overlap"
                ),
            ):
                check_pair_suite(
                    suite,
                    excluded=CalibrationCohortExclusions(
                        frozenset(case_ids), frozenset(pins)
                    ),
                )

    def test_native_sources_participate_in_the_overlap_check(self):
        qualification, study, review = study_fixture(request_plan())
        qualification["policy"].update(
            {"minimum_comparable_groups": 1, "minimum_agreement_lower_bound": 0}
        )
        suite = pairwise_suite(suite_result(qualification, study, review))
        self.assertEqual(check_pair_suite(suite)["decision"], "pass")
        pinned_source = review["sources"][0]["expected_fingerprint"]
        with self.assertRaisesRegex(
            ArtifactError, "calibration_release_cohort_overlap"
        ):
            check_pair_suite(
                suite,
                excluded=CalibrationCohortExclusions(
                    frozenset(), frozenset({pinned_source})
                ),
            )
