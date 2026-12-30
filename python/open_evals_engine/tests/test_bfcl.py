"""Exercise sealed BFCL intake, decoded call scoring, and transport parity."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import unittest
from copy import deepcopy
from hashlib import sha256
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from wsgiref.simple_server import WSGIRequestHandler, make_server

from open_evals_engine.artifacts import (
    ArtifactError,
    encode_artifact,
    execute_plan,
    verify_record,
)
from open_evals_engine.bfcl import bfcl_inputs, bfcl_matrix, prepare_bfcl
from open_evals_engine.worker_api import create_app

_TOOL = {
    "name": "rooms.lookup",
    "description": "Return open meeting rooms.",
    "parameters": {
        "type": "dict",
        "properties": {
            "floor": {"type": "integer"},
            "name": {"type": "string"},
            "distance": {"type": "float"},
            "labels": {"type": "array", "items": {"type": "string"}},
            "options": {"type": "dict"},
            "holds": {"type": "array", "items": {"type": "dict"}},
            "hint": {"type": "string"},
        },
        "required": ["floor", "name", "distance", "labels", "options", "holds"],
    },
}


def _choices(floor):
    return {
        "rooms.lookup": {
            "floor": [floor],
            "name": ["North-East", "NE"],
            "distance": [2.0],
            "labels": [["Private room", "Hand-off"]],
            "options": [{"office": ["Floor 4"], "zone": ["", "N"]}],
            "holds": [[{"status": ["No hold"]}, {"status": ["Approved"]}]],
            "hint": [""],
            "unlisted_optional": [""],
        }
    }


def _call(floor):
    return {
        "name": "rooms.lookup",
        "arguments": {
            "floor": floor,
            "name": " north east ",
            "distance": 2,
            "labels": ["PRIVATE ROOM", "handoff"],
            "options": {"office": "floor-4"},
            "holds": [{"status": "no-hold"}, {"status": "approved"}],
        },
    }


def _file(rows):
    text = "\n".join(json.dumps(row) for row in rows) + "\n"
    return {"text": text, "sha256": sha256(text.encode()).hexdigest()}


def _request(category="parallel_multiple"):
    ids = [category + "_9", category + "_18"]
    questions = [
        {
            "id": row_id,
            "question": [[{"role": "user", "content": f"Find rooms for {row_id}"}]],
            "function": [_TOOL],
        }
        for row_id in ids
    ]
    counts = list(reversed(range(len(ids))))
    answers = [
        {"id": ids[i], "ground_truth": [_choices(i + 1), _choices(i + 2)]}
        for i in counts
    ]
    if category in ("irrelevance", "live_relevance"):
        answers = None
    return {
        "schema": "open-evals-bfcl-prepare-v1",
        "category": category,
        "case_ids": ids,
        "questions": _file(questions),
        "answers": _file(answers) if answers is not None else None,
    }


def _bind(source, calls):
    return {
        "source": source,
        "expected_fingerprint": source["fingerprint"],
        "dataset": "bfcl-fixture",
        "eval_set": "decoded-python",
        "threshold": 100,
        "outputs": [
            {"row_id": row["row_id"], "output": call}
            for row, call in zip(source["rows"], calls, strict=True)
        ],
    }


class QuietHandler(WSGIRequestHandler):
    def log_message(self, *args: object) -> None:
        pass


class BfclTests(unittest.TestCase):
    def test_parallel_calls_match_unordered_with_schema_and_value_checks(self):
        source = prepare_bfcl(_request())
        good = [[_call(2), _call(1)], [_call(3), _call(2)]]
        artifact = execute_plan(bfcl_matrix(_bind(source, good)))
        self.assertEqual(artifact["decision"], "pass")
        self.assertTrue(verify_record(artifact)["verified"])
        self.assertEqual(
            artifact["results"][0]["metric_implementation_id"], "core:bfcl_python_calls"
        )

        for edit in (
            "duplicate_call",
            "unexpected_parameter",
            "missing_required",
            "wrong_type",
            "dict_order",
            "list_order",
        ):
            with self.subTest(edit=edit):
                broken = deepcopy(good)
                args = broken[0][0]["arguments"]
                if edit == "duplicate_call":
                    broken[0][1] = broken[0][0]
                elif edit == "unexpected_parameter":
                    args["unknown"] = 1
                elif edit == "missing_required":
                    args.pop("name")
                elif edit == "wrong_type":
                    broken[0][1]["arguments"]["floor"] = True
                elif edit == "dict_order":
                    args["holds"].reverse()
                else:
                    args["labels"].reverse()
                report = execute_plan(bfcl_matrix(_bind(source, broken)))
                self.assertEqual(
                    [row["passed"] for row in report["results"]], [False, True]
                )

    def test_relevance_checks_a_decoded_call_without_using_an_answer_key(self):
        for category, success in (("irrelevance", []), ("live_relevance", [_call(2)])):
            with self.subTest(category=category):
                source = prepare_bfcl(_request(category))
                wrong = [_call(1)] if category == "irrelevance" else []
                results = execute_plan(bfcl_matrix(_bind(source, [success, wrong])))[
                    "results"
                ]
                self.assertEqual(
                    [result["passed"] for result in results], [True, False]
                )
                malformed = execute_plan(bfcl_matrix(_bind(source, [None, {}])))[
                    "results"
                ]
                self.assertEqual(
                    [result["annotation"] for result in malformed],
                    ["bfcl_invalid_decoded_calls"] * 2,
                )

    def test_preparation_projection_and_binding_fail_closed(self):
        request = _request()
        source = prepare_bfcl(request)
        inputs = bfcl_inputs(
            {"source": source, "expected_fingerprint": source["fingerprint"]}
        )
        self.assertEqual([row["row_id"] for row in inputs["rows"]], request["case_ids"])
        self.assertEqual(set(inputs["rows"][0]), {"row_id", "input"})
        self.assertNotIn("North-East", json.dumps(inputs))
        invalid_pin = {
            **request,
            "questions": {**request["questions"], "sha256": "a" * 64},
        }
        with self.assertRaisesRegex(ArtifactError, "bfcl_source_pin_mismatch"):
            prepare_bfcl(invalid_pin)
        with self.assertRaisesRegex(ArtifactError, "unsupported_bfcl_category"):
            prepare_bfcl({**request, "category": "simple_java"})
        keys = [json.loads(line) for line in request["answers"]["text"].splitlines()]
        with self.assertRaisesRegex(
            ArtifactError, "bfcl_source_case_coverage_mismatch"
        ):
            prepare_bfcl({**request, "answers": _file(keys[1:])})
        keys[0]["ground_truth"][0]["rooms.lookup"]["not_offered"] = [42]
        with self.assertRaisesRegex(ArtifactError, "invalid_bfcl_ground_truth"):
            prepare_bfcl({**request, "answers": _file(keys)})
        edited = deepcopy(source)
        edited["rows"][0]["input"]["messages"][0]["content"] = "changed"
        with self.assertRaisesRegex(ArtifactError, "bfcl_prepared_pin_mismatch"):
            bfcl_inputs(
                {"source": edited, "expected_fingerprint": source["fingerprint"]}
            )
        supplied = _bind(source, [[], []])
        supplied["outputs"][0]["row_id"] = supplied["outputs"][1]["row_id"]
        with self.assertRaisesRegex(ArtifactError, "bfcl_output_coverage_mismatch"):
            bfcl_matrix(supplied)

    def test_cli_and_authenticated_worker_produce_the_same_replayable_results(self):
        token = "open-evals-bfcl-fixture-worker-token"
        with make_server(
            "127.0.0.1", 0, create_app(token), handler_class=QuietHandler
        ) as server:
            worker = threading.Thread(target=server.serve_forever)
            worker.start()
            try:
                origin = f"http://127.0.0.1:{server.server_port}"

                def post(path, value, key=token):
                    request = Request(
                        origin + path,
                        data=encode_artifact(value),
                        headers={
                            "Authorization": "Bearer " + key,
                            "Content-Type": "application/json",
                        },
                    )
                    with urlopen(request, timeout=15) as response:
                        return json.load(response)

                def agree(command, path, value):
                    cli = subprocess.run(
                        [sys.executable, "-B", "-m", "open_evals_engine", command, "-"],
                        input=encode_artifact(value),
                        env=os.environ.copy(),
                        capture_output=True,
                        timeout=15,
                    )
                    self.assertEqual(cli.returncode, 0, cli.stderr)
                    result = json.loads(cli.stdout)
                    self.assertEqual(result, post(path, value))
                    return result

                request = _request()
                with self.assertRaises(HTTPError) as denied:
                    post("/v1/imports/bfcl", request, key="wrong")
                self.assertEqual(denied.exception.code, 401)
                source = agree("bfcl-prepare", "/v1/imports/bfcl", request)
                pin = {"source": source, "expected_fingerprint": source["fingerprint"]}
                inputs = agree("bfcl-inputs", "/v1/imports/bfcl/inputs", pin)
                self.assertEqual(len(inputs["rows"]), 2)
                plan = agree(
                    "bfcl-matrix",
                    "/v1/imports/bfcl/matrix",
                    _bind(source, [[_call(2), _call(1)], [_call(3), _call(2)]]),
                )
                run = agree("run", "/v1/runs", plan)
                self.assertTrue(agree("verify", "/v1/runs/verify", run)["verified"])
                with self.assertRaises(HTTPError) as rejected:
                    post(
                        "/v1/imports/bfcl/inputs",
                        {**pin, "expected_fingerprint": "0" * 64},
                    )
                self.assertEqual(rejected.exception.code, 422)
            finally:
                server.shutdown()
                worker.join()
