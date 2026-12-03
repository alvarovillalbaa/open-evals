"""Verify BFCL's last-chat rule and the pins on captured agentic evidence."""

from __future__ import annotations

import json
import subprocess
import sys
import threading
import unittest
from copy import deepcopy
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from wsgiref.simple_server import make_server

from open_evals_engine.artifacts import (
    ArtifactError,
    encode_artifact,
    execute_plan,
    verify_record,
)
from open_evals_engine.bfcl_agentic import (
    bfcl_agentic_inputs,
    bfcl_agentic_matrix,
    prepare_bfcl_agentic,
)
from open_evals_engine.evaluators.bfcl_agentic import AGENTIC_TRACE_SCHEMA
from open_evals_engine.worker_api import create_app
from test_bfcl import QuietHandler, _file


def request_fixture(category="web_search"):
    ids = [f"{category}_north-1", f"{category}_south-2"]
    scenario = {"scenario": "customer"} if category == "memory" else {}
    tool = "MemoryAPI" if scenario else "WebSearchAPI"
    questions = [
        {
            "id": row_id,
            "question": [[{"role": "user", "content": "What is the answer?"}]],
            "involved_classes": [tool],
            **scenario,
        }
        for row_id in ids
    ]
    answers = [
        {
            "id": row_id,
            "ground_truth": ["North-East Hall", "NE Hall"],
            "source": ["reference-citation"],
            **({} if scenario else {"num_hops": 1}),
        }
        for row_id in reversed(ids)
    ]
    warmups = (
        {
            "customer": _file(
                [
                    {**questions[0], "id": row_id, "topic": "customer facts"}
                    for row_id in (
                        "memory_prereq_customer_3",
                        "memory_prereq_customer_1",
                    )
                ]
            )
        }
        if scenario
        else {}
    )
    return {
        "schema": "open-evals-bfcl-agentic-prepare-v1",
        "category": category,
        "case_ids": ids,
        "questions": _file(questions),
        "answers": _file(answers),
        "memory_prerequisites": warmups,
    }


def _message(content):
    return {"kind": "message", "content": content}


def _trace(*turns):
    return {"schema": AGENTIC_TRACE_SCHEMA, "turns": list(turns)}


def _pin(source):
    return {"source": source, "expected_fingerprint": source["fingerprint"]}


def _bind(source, traces):
    return {
        **_pin(source),
        "expected_target_fingerprint": "a" * 64,
        "dataset": "bfcl-agentic-fixture",
        "eval_set": "final-answer",
        "threshold": 50,
        "observations": _file(
            [
                {
                    "schema": "open-evals-bfcl-agentic-observations-v1",
                    "source_fingerprint": source["fingerprint"],
                    "target_fingerprint": "a" * 64,
                    "rows": [
                        {"row_id": row["row_id"], "trace": trace}
                        for row, trace in zip(source["rows"], traces, strict=True)
                    ],
                }
            ]
        ),
    }


class BfclAgenticTests(unittest.TestCase):
    def test_last_chat_message_and_matching_follow_published_rules(self):
        source = prepare_bfcl_agentic(request_fixture())
        tool = {"kind": "tool"}
        cases = (
            (
                _trace(
                    [
                        _message("prelude"),
                        tool,
                        _message(["NORTH(EAST) HALL.", "ignored"]),
                        tool,
                    ]
                ),
                True,
                "answer_found",
            ),
            (
                _trace([_message("NE Hall"), tool, _message(["wrong", "NE Hall"])]),
                False,
                "answer_not_found",
            ),
            (_trace([_message("xNE Hallway")]), False, "answer_not_found"),
            (_trace([_message("NE  Hall")]), False, "answer_not_found"),
            (_trace([_message("NE Hall"), _message("")]), False, "no_last_message"),
            (_trace([tool]), False, "no_last_message"),
            (_trace(), False, "inference_error"),
            (_trace([_message("NE Hall")], []), False, "inference_error"),
        )
        for trace, passed, annotation in cases:
            with self.subTest(annotation=annotation):
                plan = bfcl_agentic_matrix(
                    _bind(source, [_trace([_message("NE Hall")]), trace])
                )
                record = execute_plan(plan)
                result = record["results"][1]
                self.assertEqual(
                    result["metric_implementation_id"], "core:bfcl_agentic_last_answer"
                )
                self.assertEqual(result["passed"], passed)
                self.assertEqual(result["annotation"], "bfcl_agentic_" + annotation)
                self.assertTrue(verify_record(record)["verified"])

    def test_memory_projection_and_capture_pins(self):
        request = request_fixture("memory")
        source = prepare_bfcl_agentic(request)
        projected = bfcl_agentic_inputs(_pin(source))
        memory = projected["memory_prerequisites"]["customer"]
        digest = request["memory_prerequisites"]["customer"]["sha256"]
        self.assertEqual(memory["sha256"], digest)
        self.assertEqual(
            [session["id"] for session in memory["sessions"]],
            ["memory_prereq_customer_3", "memory_prereq_customer_1"],
        )
        self.assertEqual(
            [row["row_id"] for row in projected["rows"]], request["case_ids"]
        )
        safe = json.dumps(projected)
        for private in ('"expected"', "reference-citation", "North-East Hall"):
            self.assertNotIn(private, safe)

        for edit in (
            "memory prerequisite digest",
            "source edit",
            "target pin",
            "capture text edit",
            "duplicate row",
            "tool payload",
        ):
            with self.subTest(edit=edit), self.assertRaises(ArtifactError):
                edited = deepcopy(request)
                if edit == "memory prerequisite digest":
                    edited["memory_prerequisites"]["customer"]["sha256"] = "0" * 64
                    prepare_bfcl_agentic(edited)
                else:
                    bound = _bind(deepcopy(source), [_trace([]), _trace([])])
                    if edit == "source edit":
                        bound["source"]["memory_prerequisites"]["customer"][
                            "sessions"
                        ].reverse()
                    elif edit == "target pin":
                        bound["expected_target_fingerprint"] = "0" * 64
                    elif edit == "capture text edit":
                        bound["observations"]["text"] += "\n"
                    else:
                        capture = json.loads(bound["observations"]["text"])
                        if edit == "duplicate row":
                            capture["rows"][1] = capture["rows"][0]
                        else:
                            capture["rows"][0]["trace"]["turns"][0].append(
                                {"kind": "tool", "content": "NE Hall"}
                            )
                        bound["observations"] = _file([capture])
                    bfcl_agentic_matrix(bound)

    def test_cli_and_authenticated_worker_agree(self):
        token = "open-evals-bfcl-agentic-fixture-token"
        with make_server(
            "127.0.0.1", 0, create_app(token), handler_class=QuietHandler
        ) as server:
            with self.subTest(transport="authenticated worker"):
                worker = threading.Thread(target=server.serve_forever)
                worker.start()
                try:

                    def post(path, value, key=token):
                        request = Request(
                            f"http://127.0.0.1:{server.server_port}{path}",
                            data=encode_artifact(value),
                            headers={
                                "Authorization": f"Bearer {key}",
                                "Content-Type": "application/json",
                            },
                        )
                        with urlopen(request, timeout=15) as response:
                            return json.load(response)

                    def agree(command, path, value):
                        cli = subprocess.run(
                            [
                                sys.executable,
                                "-B",
                                "-m",
                                "open_evals_engine",
                                command,
                                "-",
                            ],
                            input=encode_artifact(value),
                            capture_output=True,
                            timeout=15,
                        )
                        self.assertEqual(cli.returncode, 0, cli.stderr)
                        result = json.loads(cli.stdout)
                        self.assertEqual(result, post(path, value))
                        return result

                    route = "/v1/imports/bfcl/agentic"
                    request = request_fixture("memory")
                    with self.assertRaises(HTTPError) as denied:
                        post(route, request, key="wrong")
                    self.assertEqual(denied.exception.code, 401)
                    source = agree("bfcl-agentic-prepare", route, request)
                    inputs = agree(
                        "bfcl-agentic-inputs", route + "/inputs", _pin(source)
                    )
                    self.assertEqual(len(inputs["rows"]), 2)
                    bound = _bind(source, [_trace([_message("NE Hall")]), _trace([])])
                    plan = agree("bfcl-agentic-matrix", route + "/matrix", bound)
                    run = agree("run", "/v1/runs", plan)
                    self.assertEqual(run["decision"], "pass")
                    self.assertTrue(agree("verify", "/v1/runs/verify", run)["verified"])
                finally:
                    server.shutdown()
                    worker.join()
