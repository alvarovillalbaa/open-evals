"""Blind output projections and consensus replay across CLI and HTTP."""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
import unittest
from collections import Counter
from copy import deepcopy
from hashlib import sha256
from pathlib import Path
from threading import Thread
from tempfile import TemporaryDirectory
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from wsgiref.simple_server import WSGIRequestHandler, make_server

from open_evals_engine.artifacts import (
    ArtifactError,
    _fingerprint,
    encode_artifact,
    execute_plan,
)
from open_evals_engine.calibration.blind_review import (
    CAPTURE_REQUEST_SCHEMA,
    REQUEST_SCHEMA,
    ReviewSourceError,
    prepare_human_review,
    resolve_blind_review,
    review_blind_view,
    seal_review_capture,
    validate_review_dataset_rows,
    validate_review_item_selection,
)
from open_evals_engine.calibration.pairwise_judge import (
    pairwise_judge_manifest,
    pairwise_judge_view,
    pairwise_judge_views,
    prepare_pairwise_judge,
    resolve_pairwise_judge,
)
from open_evals_engine.worker_api import create_app

PACKAGE = Path(__file__).resolve().parents[1]
WORKER_ROOT = Path(os.environ.get("OPEN_EVALS_TEST_WORKER_ROOT", PACKAGE.parent.parent))
CLI = WORKER_ROOT / "apps" / "cli" / "bin" / "open-evals.mjs"
TOKEN = "human-review-local-fixture-token-only"
ROWS = ["first", "second", "third", "fourth"]


def source(prefix, *, different=False):
    record = execute_plan(
        {
            "schema": "open-evals-engine-plan-v1",
            "dataset": "blind-fixtures",
            "dataset_kind": "synthetic_seed",
            "eval_set": f"{prefix}-private",
            "threshold": 100,
            "evaluators": [
                {
                    "name": "cohort-check",
                    "metric_id": "trajectory_tool_used",
                    "threshold": 100,
                    "params": {"trace": "$trace", "tool": "lookup"},
                }
            ],
            "rows": [
                {
                    "row_id": row,
                    "input": f"query-{row}" if not different else "changed input",
                    "output": f"{prefix} answer {row}",
                    "expected": "private gold",
                    "trace": [{"name": "lookup", "reason": "private grader material"}],
                }
                for row in [*ROWS, "held-back"]
            ],
        }
    )
    return {"record": record, "expected_fingerprint": record["fingerprint"]}


def request_plan():
    return {
        "schema": REQUEST_SCHEMA,
        "review_id": "operator-panel",
        "kind": "pairwise",
        "row_ids": ROWS,
        "instructions": "Choose the better answer.",
        "agreement_tolerance": 0.2,
        "blind_seed": "3" * 64,
        "sources": [source("short"), source("long")],
    }


def captured_result(prefix):
    rows = [
        {
            "row_id": row,
            "output": f"{prefix} answer {row}",
            "input": "private source input",
            "expected": "private gold",
            "trace": [{"reason": "private grader material"}],
        }
        for row in [*ROWS, "held-back"]
    ]
    return encode_artifact({"executed_row_ids": ROWS, "rows": rows}) + b"\r\n"


def captured_request_plan(row_ids=None):
    selection = ROWS if row_ids is None else row_ids
    sources = []
    for prefix in ("short", "long"):
        raw = captured_result(prefix)
        capture = seal_review_capture(
            raw,
            expected_result_sha256=sha256(raw).hexdigest(),
            fixture_sha256="4" * 64,
            row_ids=selection,
        )
        sources.append(
            {"capture": capture, "expected_fingerprint": capture["fingerprint"]}
        )
    return {
        "schema": CAPTURE_REQUEST_SCHEMA,
        "review_id": "captured-panel",
        "kind": "pairwise",
        "row_ids": selection,
        "instructions": "Choose the better answer.",
        "agreement_tolerance": 0.2,
        "blind_seed": "3" * 64,
        "sources": sources,
    }


def item_request(plan, **extra):
    return {"plan": plan, "expected_plan_fingerprint": plan["fingerprint"], **extra}


def receipt(item, index, label, *, role="primary", score=0.8):
    view = item["view"]
    identifier = item["row_id"] + f"-{index}"
    return {
        "id": identifier,
        "reviewer": f"reviewer-{index}",
        "role": role,
        "label": label,
        "score": score,
        "critical_failure": False,
        "evidence_sha256": view["evidence_sha256"],
    }


class BlindReviewTests(unittest.TestCase):
    def test_capture_cli_seals_only_selected_executed_outputs_in_order(self):
        raw = captured_result("short")
        options = {
            "expected_result_sha256": sha256(raw).hexdigest(),
            "fixture_sha256": "4" * 64,
            "row_ids": ["second", "first"],
        }
        capture = seal_review_capture(raw, **options)
        self.assertEqual(
            capture["rows"],
            [
                {"row_id": "second", "output": "short answer second"},
                {"row_id": "first", "output": "short answer first"},
            ],
        )
        for hidden in (b"private", b"held-back"):
            self.assertNotIn(hidden, encode_artifact(capture))

        structured = json.loads(raw)
        for row in structured["rows"]:
            row["output"] = {
                "output_text": row["output"],
                "trace": "private nested trace",
            }
        structured_raw = encode_artifact(structured)
        structured_options = {
            **options,
            "expected_result_sha256": sha256(structured_raw).hexdigest(),
        }
        with self.assertRaisesRegex(
            ArtifactError, "human_review_capture_requires_output_field"
        ):
            seal_review_capture(structured_raw, **structured_options)
        projected = seal_review_capture(
            structured_raw, **structured_options, output_field="output_text"
        )
        self.assertEqual(projected["rows"], capture["rows"])
        self.assertNotIn(b"private nested trace", encode_artifact(projected))
        with self.assertRaisesRegex(
            ArtifactError, "human_review_capture_output_field_missing"
        ):
            seal_review_capture(
                structured_raw, **structured_options, output_field="missing"
            )
        with self.assertRaisesRegex(
            ArtifactError, "human_review_capture_result_pin_mismatch"
        ):
            seal_review_capture(raw.rstrip(), **options)
        with self.assertRaisesRegex(
            ArtifactError, "human_review_source_row_not_executed"
        ):
            seal_review_capture(raw, **{**options, "row_ids": ["held-back"]})

        with TemporaryDirectory() as directory:
            out = Path(directory) / "capture.json"
            command = [
                "node",
                str(CLI),
                "engine",
                "human-review-capture",
                "-",
                "--result-sha256",
                options["expected_result_sha256"],
                "--fixture-sha256",
                options["fixture_sha256"],
                "--row-id",
                "second",
                "--row-id",
                "first",
                "--out",
                str(out),
            ]
            env = {**os.environ, "OPEN_EVALS_PYTHON": sys.executable}
            made = subprocess.run(
                command, input=raw, env=env, capture_output=True, timeout=12
            )
            self.assertEqual(made.returncode, 0, made.stderr)
            self.assertEqual(made.stdout, b"")
            self.assertEqual(out.read_bytes(), encode_artifact(capture) + b"\n")
            self.assertEqual(stat.S_IMODE(out.stat().st_mode), 0o600)
            collision = subprocess.run(
                command, input=raw, env=env, capture_output=True, timeout=12
            )
            self.assertNotEqual(collision.returncode, 0)
            self.assertEqual(out.read_bytes(), encode_artifact(capture) + b"\n")

    def test_captured_pair_requires_matching_fixture_distinct_results_and_exact_rows(
        self,
    ):
        request = captured_request_plan()
        plan = prepare_human_review(request)
        self.assertEqual(
            plan["sources"], [s["expected_fingerprint"] for s in request["sources"]]
        )
        projected = review_blind_view(item_request(plan, row_id="first"))
        self.assertEqual(
            {entry["text"] for entry in projected["outputs"]},
            {"short answer first", "long answer first"},
        )
        self.assertNotIn(
            request["sources"][0]["expected_fingerprint"].encode(),
            encode_artifact(projected),
        )

        tampered = deepcopy(request)
        tampered["sources"][0]["capture"]["rows"][0]["output"] = "Changed output"
        with self.assertRaisesRegex(ArtifactError, "human_review_capture_pin_mismatch"):
            prepare_human_review(tampered)
        for field, value, code in (
            ("fixture_sha256", "2" * 64, "human_review_sources_incomparable"),
            (
                "result_sha256",
                request["sources"][0]["capture"]["result_sha256"],
                "human_review_sources_incomparable",
            ),
            (
                "rows",
                list(reversed(request["sources"][1]["capture"]["rows"])),
                "human_review_capture_selection_mismatch",
            ),
            (
                "rows",
                [{"row_id": row, "output": "ok", "trace": []} for row in ROWS],
                "invalid_artifact_fields",
            ),
        ):
            changed = deepcopy(request)
            candidate = changed["sources"][1]["capture"]
            candidate.pop("fingerprint")
            candidate[field] = value
            changed["sources"][1]["expected_fingerprint"] = candidate["fingerprint"] = (
                _fingerprint(candidate)
            )
            with self.subTest(field=field), self.assertRaisesRegex(ArtifactError, code):
                prepare_human_review(changed)

    def test_review_manifest_must_match_authoritative_row_bytes_in_order(self):
        rows = (
            b'{"metadata":{"row_id":"second"}}\r\n{"metadata":{"row_id":"first"}}\r\n'
        )
        checksum = sha256(rows).hexdigest()
        manifest = {
            "schema": "eval_dataset_manifest",
            "schema_version": 1,
            "row_count": 2,
            "row_ids": ["second", "first"],
            "normalized_rows_checksum": checksum,
        }
        pins = {
            "row_count": 2,
            "rows_checksum": checksum,
            "attachment_checksum": checksum,
        }
        self.assertEqual(
            validate_review_dataset_rows(manifest, read_rows=lambda: rows, **pins),
            ["second", "first"],
        )
        with self.assertRaisesRegex(ReviewSourceError, "inconsistent_row_manifest"):
            validate_review_dataset_rows(
                manifest,
                **{**pins, "attachment_checksum": "0" * 64},
                read_rows=lambda: self.fail(
                    "Invalid manifest must fail before reading rows"
                ),
            )
        for raw, code in (
            (rows.replace(b"second", b"other"), "manifest_row_id_mismatch"),
            (b'{"metadata":{"row_id":null}}', "dataset_row_id_missing"),
            (b"\xff", "invalid_dataset_jsonl"),
        ):
            with (
                self.subTest(code=code),
                self.assertRaisesRegex(ReviewSourceError, code),
            ):
                validate_review_dataset_rows(manifest, read_rows=lambda: raw, **pins)

    def test_review_item_hashes_identify_unique_rows_in_the_pinned_order(self):
        def hash_row_id(row_id):
            return sha256(encode_artifact(row_id)).hexdigest()

        selected = ["second", "first"]
        hashes = [hash_row_id(row_id) for row_id in selected]
        options = {
            "dataset_row_ids": ["first", "second", "third"],
            "row_limit": 2,
            "planned_row_ids": selected,
            "hash_row_id": hash_row_id,
        }
        self.assertEqual(validate_review_item_selection(hashes, **options), selected)
        for changes, code in (
            ({"row_limit": 3}, "review_item_count_mismatch"),
            (
                {"dataset_row_ids": ["first", "second", "first"]},
                "review_item_row_not_unique",
            ),
            ({"dataset_row_ids": ["second", "third"]}, "review_item_row_not_unique"),
            ({"planned_row_ids": selected[::-1]}, "review_item_order_mismatch"),
        ):
            with (
                self.subTest(code=code),
                self.assertRaisesRegex(ReviewSourceError, code),
            ):
                validate_review_item_selection(hashes, **{**options, **changes})

    def test_blinded_views_balance_positions_and_bind_only_the_selected_outputs(self):
        raw = request_plan()
        plan = prepare_human_review(raw)
        self.assertEqual(plan, prepare_human_review(raw))
        assignments = Counter(item["source_by_label"]["A"] for item in plan["items"])
        self.assertEqual(set(assignments.values()), {2})
        self.assertEqual(set(assignments), set(plan["sources"]))
        item = plan["items"][0]
        view = review_blind_view(item_request(plan, row_id="first"))
        self.assertEqual(view, item["view"])
        self.assertEqual(
            set(view), {"schema", "id", "instructions", "outputs", "evidence_sha256"}
        )
        self.assertEqual([output["label"] for output in view["outputs"]], ["A", "B"])
        self.assertNotEqual(view["id"], "first")
        wire = encode_artifact(view)
        for secret in (
            b"private gold",
            b"private grader",
            b"held-back",
            b"operator-panel",
            *(pin.encode() for pin in plan["sources"]),
        ):
            self.assertNotIn(secret, wire)
        edited = deepcopy(plan)
        edited["items"][0]["view"]["gold"] = "private gold"
        edited["fingerprint"] = _fingerprint(
            {key: value for key, value in edited.items() if key != "fingerprint"}
        )
        with self.assertRaisesRegex(ArtifactError, "invalid_artifact_fields"):
            review_blind_view(item_request(edited, row_id="first"))
        with self.assertRaisesRegex(ArtifactError, "human_review_sources_incomparable"):
            prepare_human_review(
                {**raw, "sources": [raw["sources"][0], source("other", different=True)]}
            )
        with self.assertRaisesRegex(
            ArtifactError, "human_review_source_row_not_executed"
        ):
            prepare_human_review({**raw, "row_ids": ["unknown"]})

    def test_pairwise_decisions_use_source_pins_after_label_swaps(self):
        plan = prepare_human_review(request_plan())
        baseline, treatment = plan["sources"]
        # Exercise both label positions for the same underlying source.
        a = next(
            item for item in plan["items"] if item["source_by_label"]["A"] == baseline
        )
        b = next(
            item for item in plan["items"] if item["source_by_label"]["B"] == baseline
        )
        tie, disputed = [item for item in plan["items"] if item not in (a, b)]
        reviews = {
            a["view"]["id"]: [receipt(a, 1, "A"), receipt(a, 2, "A")],
            b["view"]["id"]: [receipt(b, 1, "B"), receipt(b, 2, "B")],
            tie["view"]["id"]: [receipt(tie, 1, "tie"), receipt(tie, 2, "tie")],
            disputed["view"]["id"]: [
                receipt(disputed, 1, "A"),
                receipt(disputed, 2, "B"),
            ],
        }
        initial = resolve_blind_review(item_request(plan, reviews=reviews))
        self.assertEqual(initial["status"], "pending")
        self.assertEqual(initial["counts"], {baseline: 2, "tie": 1, "pending": 1})
        label = next(
            label
            for label, pin in disputed["source_by_label"].items()
            if pin == treatment
        )
        reviews[disputed["view"]["id"]].append(
            receipt(disputed, 3, label, role="adjudication", score=0.9)
        )
        resolved = resolve_blind_review(item_request(plan, reviews=reviews))
        self.assertEqual(resolved["status"], "resolved")
        self.assertEqual(resolved["counts"], {baseline: 2, treatment: 1, "tie": 1})
        self.assertEqual(
            resolve_blind_review(
                item_request(
                    plan,
                    reviews={
                        key: list(reversed(value)) for key, value in reviews.items()
                    },
                )
            ),
            resolved,
        )
        wrong = deepcopy(reviews)
        wrong[b["view"]["id"]][0]["evidence_sha256"] = a["view"]["evidence_sha256"]
        with self.assertRaisesRegex(
            ArtifactError, "invalid_calibration_review_receipt"
        ):
            resolve_blind_review(item_request(plan, reviews=wrong))
        wrong = deepcopy(reviews)
        wrong[b["view"]["id"]][0]["id"] = wrong[a["view"]["id"]][0]["id"]
        with self.assertRaisesRegex(
            ArtifactError, "invalid_calibration_review_receipt"
        ):
            resolve_blind_review(item_request(plan, reviews=wrong))

    def test_batch_projection_preserves_order_and_matches_the_manifest(self):
        human = prepare_human_review(request_plan())
        request = {
            "human_plan": human,
            "expected_human_plan_fingerprint": human["fingerprint"],
            "judge": {
                "provider": "openai-decisions",
                "model": "fixture-model",
                "minimum_confidence": 0.8,
                "input_token_ceiling": 8192,
                "output_token_ceiling": 0,
                "maximum_calls": 8,
            },
        }
        study = {
            **request,
            "expected_plan_fingerprint": prepare_pairwise_judge(request)["fingerprint"],
        }
        manifest = pairwise_judge_manifest(study)
        entries = list(reversed(manifest["jobs"]))
        selection = [job["view_id"] for job in entries]
        batch = pairwise_judge_views({**study, "view_ids": selection})
        self.assertEqual(
            batch["jobs"],
            [
                pairwise_judge_view(
                    {**study, "row_id": entry["row_id"], "order": entry["order"]}
                )
                for entry in entries
            ],
        )
        self.assertEqual(batch["plan_fingerprint"], study["expected_plan_fingerprint"])
        for changed, error in (
            ([], "invalid_pairwise_judge_view_batch"),
            ([*selection, "0" * 64], "invalid_pairwise_judge_view_batch"),
            ([selection[0], selection[0]], "duplicate_pairwise_judge_view"),
            (["0" * 64], "unknown_pairwise_judge_view"),
        ):
            with (
                self.subTest(error=error),
                self.assertRaisesRegex(ArtifactError, error),
            ):
                pairwise_judge_views({**study, "view_ids": changed})

    def test_machine_pairwise_orders_map_to_source_and_preserve_abstentions(self):
        human = prepare_human_review(request_plan())
        request = {
            "human_plan": human,
            "expected_human_plan_fingerprint": human["fingerprint"],
            "judge": {
                "provider": "openai-decisions",
                "model": "fixture-model",
                "minimum_confidence": 0.8,
                "input_token_ceiling": 8192,
                "output_token_ceiling": 4,
                "maximum_calls": 8,
            },
        }
        plan = prepare_pairwise_judge(request)
        self.assertEqual(plan["calls"], 8)
        study = {**request, "expected_plan_fingerprint": plan["fingerprint"]}
        responses = {}
        reviews = {}
        for index, (item, choices) in enumerate(zip(
            human["items"], [("A", "B"), ("A", "A"), ("tie", "tie"), ("A", "B")],
            strict=True,
        )):
            reviews[item["view"]["id"]] = [receipt(item, 1, "A"), receipt(item, 2, "A")]
            jobs = []
            for order, choice in zip(("original", "reversed"), choices, strict=True):
                job = pairwise_judge_view({**study, "row_id": item["row_id"], "order": order})
                public = encode_artifact(job)
                self.assertNotIn("row_id", job)
                self.assertNotIn("source_by_label", job)
                for private in [*human["sources"], "private gold", "private grader material"]:
                    self.assertNotIn(private.encode(), public)
                jobs.append(job["view"])
                responses[job["view"]["id"]] = {
                    "schema": "open-evals-pairwise-judge-receipt-v1",
                    "job_fingerprint": job["fingerprint"],
                    "provider": "openai-decisions", "model": "fixture-model",
                    "request_id": f"request-{index}-{order}", "choice": choice,
                    "confidence": 0.7 if index == 3 else 0.9,
                    "comparison_probability": 0.9, "input_tokens": 50, "output_tokens": 0,
                }
            self.assertNotEqual(jobs[0]["id"], jobs[1]["id"])
            self.assertEqual(
                [entry["text"] for entry in jobs[0]["outputs"]],
                [entry["text"] for entry in reversed(jobs[1]["outputs"])],
            )
        input_data = {**study, "receipts": responses, "human_reviews": reviews}
        report = resolve_pairwise_judge(input_data)
        self.assertEqual(report["counts"], {
            "preferred": 1, "position_sensitive": 1, "tie": 1, "abstained": 1,
        })
        self.assertEqual(report["rows"][0]["preference"], human["items"][0]["source_by_label"]["A"])
        self.assertIsNone(report["rows"][1]["preference"])
        self.assertEqual(report["human_agreement"], {"human_resolved": 4, "compared": 2, "agreed": 1, "disagreed": 1})
        self.assertEqual(resolve_pairwise_judge({
            **input_data, "receipts": dict(reversed(tuple(responses.items()))),
        }), report)
        view_a, view_b = list(responses)[:2]
        missing = {key: value for key, value in responses.items() if key != view_b}
        self.assertEqual(resolve_pairwise_judge({**input_data, "receipts": missing})["status"], "pending")
        for update, message in [
            ({"job_fingerprint": responses[view_a]["job_fingerprint"]}, "receipt_binding_mismatch"),
            ({"request_id": responses[view_a]["request_id"]}, "duplicate_pairwise_judge_request_id"),
            ({"input_tokens": 8193}, "invalid_pairwise_judge_limit"),
        ]:
            changed = {**responses, view_b: {**responses[view_b], **update}}
            with self.assertRaisesRegex(ArtifactError, message):
                resolve_pairwise_judge({**input_data, "receipts": changed})
        with self.assertRaisesRegex(ArtifactError, "call_budget_exceeded"):
            prepare_pairwise_judge({**request, "judge": {**request["judge"], "maximum_calls": 7}})
        with self.assertRaisesRegex(ArtifactError, "plan_pin_mismatch"):
            resolve_pairwise_judge({**input_data, "expected_plan_fingerprint": "0" * 64})

    def test_cli_and_authenticated_http_match_for_all_stages(self):
        root = str(PACKAGE / "src")
        pinned = os.environ.get("OPEN_EVALS_TEST_ENGINE_PIN")
        python_path = {} if pinned else {"PYTHONPATH": root}
        environment = {
            "PATH": os.environ["PATH"],
            **python_path,
            "OPEN_EVALS_PYTHON": sys.executable,
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        with patch.dict(os.environ, python_path):
            app = create_app(TOKEN, distribution_pin=Path(pinned) if pinned else None)

        class Handler(WSGIRequestHandler):
            def log_message(self, *_args):
                pass

        with make_server("127.0.0.1", 0, app, handler_class=Handler) as server:
            thread = Thread(target=server.serve_forever)
            thread.start()

            def compare(action, request, status=0, *, pairwise=False):
                raw = encode_artifact(request)
                command = "pairwise-judge" if pairwise else "human-review"
                api = "pairwise-judges" if pairwise else "human-reviews"
                cli = subprocess.run(
                    ["node", str(CLI), "engine", f"{command}-{action}", "-"],
                    input=raw,
                    capture_output=True,
                    env=environment,
                    timeout=10,
                    check=False,
                )
                self.assertEqual(cli.returncode, status, cli.stderr)
                with urlopen(
                    Request(
                        f"http://127.0.0.1:{server.server_port}/v1/{api}/{action}",
                        data=raw,
                        headers={
                            "Content-Type": "application/json",
                            "Authorization": f"Bearer {TOKEN}",
                        },
                    ),
                    timeout=8,
                ) as response:
                    self.assertEqual(response.status, 200)
                    self.assertEqual(response.read(), cli.stdout)
                return json.loads(cli.stdout)

            try:
                raw = request_plan()
                plan = compare(
                    "plan",
                    {
                        **raw,
                        "kind": "rubric_scoring",
                        "row_ids": ["first"],
                        "sources": raw["sources"][:1],
                    },
                )
                view = compare("view", item_request(plan, row_id="first"))
                compare("resolve", item_request(plan, reviews={}), 3)
                first = plan["items"][0]
                reviews = {
                    view["id"]: [receipt(first, 1, "pass"), receipt(first, 2, "pass")]
                }
                completed = compare("resolve", item_request(plan, reviews=reviews))
                self.assertEqual(completed["counts"], {"pass": 1})

                human = compare("plan", captured_request_plan(["first"]))
                scope = {
                    "human_plan": human, "expected_human_plan_fingerprint": human["fingerprint"],
                    "judge": {
                        "provider": "openai-decisions", "model": "fixture-model",
                        "minimum_confidence": 0.8, "input_token_ceiling": 8192,
                        "output_token_ceiling": 0, "maximum_calls": 2,
                    },
                }
                pair = compare("plan", scope, pairwise=True)
                with self.assertRaises(HTTPError) as unauthorized:
                    urlopen(
                        Request(
                            f"http://127.0.0.1:{server.server_port}/v1/pairwise-judges/plan",
                            data=encode_artifact(scope),
                            headers={"Content-Type": "application/json"},
                        ),
                        timeout=8,
                    )
                self.assertEqual(unauthorized.exception.code, 401)
                study = {**scope, "expected_plan_fingerprint": pair["fingerprint"]}
                manifest = compare("manifest", study, pairwise=True)
                self.assertEqual([job["order"] for job in manifest["jobs"]], ["original", "reversed"])
                self.assertNotIn(human["sources"][0].encode(), encode_artifact(manifest))
                job = compare("view", {**study, "row_id": "first", "order": "reversed"}, pairwise=True)
                self.assertEqual(job["schema"], "open-evals-pairwise-judge-job-v1")
                self.assertEqual(manifest["jobs"][1]["view_id"], job["view"]["id"])
                self.assertEqual(manifest["jobs"][1]["job_fingerprint"], job["fingerprint"])
                compare("resolve", {**study, "receipts": {}, "human_reviews": {}}, 3, pairwise=True)
                forward = compare(
                    "view", {**study, "row_id": "first", "order": "original"}, pairwise=True,
                )
                batch = compare(
                    "views", {**study, "view_ids": [job["view"]["id"], forward["view"]["id"]]},
                    pairwise=True,
                )
                self.assertEqual(batch["jobs"], [job, forward])
                receipts = {
                    presented["view"]["id"]: {
                        "schema": "open-evals-pairwise-judge-receipt-v1",
                        "job_fingerprint": presented["fingerprint"],
                        "provider": "openai-decisions", "model": "fixture-model",
                        "request_id": f"fixture-{label}", "choice": label,
                        "confidence": 0.9, "comparison_probability": 0.9,
                        "input_tokens": 25, "output_tokens": 0,
                    }
                    for presented, label in ((forward, "A"), (job, "B"))
                }
                report = compare(
                    "resolve", {**study, "receipts": receipts, "human_reviews": {}},
                    pairwise=True,
                )
                self.assertEqual(report["counts"], {"preferred": 1})
                qualification = compare(
                    "qualification-plan",
                    {
                        "schema": "open-evals-pairwise-qualification-request-v1",
                        "study": study,
                        "groups": {"first": "fixture-group"},
                        "policy": {
                            "confidence_level": 0.95,
                            "minimum_comparable_groups": 1,
                            "minimum_comparable_fraction": 1,
                            "minimum_agreement_lower_bound": 0,
                            "maximum_position_sensitive_fraction": 0.1,
                        },
                    },
                    pairwise=True,
                )
                gate = compare(
                    "qualify",
                    {
                        "plan": qualification,
                        "expected_qualification_fingerprint": qualification["fingerprint"],
                        "study": {**study, "receipts": receipts, "human_reviews": {}},
                    },
                    3,
                    pairwise=True,
                )
                self.assertEqual(gate["decision"], "inconclusive")
                self.assertEqual(gate["study_report_fingerprint"], report["fingerprint"])
            finally:
                server.shutdown()
                thread.join()


if __name__ == "__main__":
    unittest.main()
