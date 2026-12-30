"""Replay captured-format provider receipts without network model calls."""

from __future__ import annotations

import json
import subprocess
import sys
import threading
import unittest
from copy import deepcopy
from hashlib import sha256
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from wsgiref.simple_server import make_server

from open_evals_engine.artifacts import (
    ArtifactError,
    encode_artifact,
    execute_plan,
    verify_record,
)
from open_evals_engine.bfcl import prepare_bfcl
from open_evals_engine.bfcl_provider import (
    bind_bfcl_provider,
    plan_bfcl_provider,
    verify_bfcl_provider,
)
from open_evals_engine.worker_api import create_app
from test_bfcl import QuietHandler, _call, _file, _request

_MODEL = "model-snapshot-fixture"
_TEXT = "Provider content omitted from the binding"
_PROFILES = (
    "openai-responses",
    "openai-chat-completions",
    "anthropic-messages",
    "gemini-generate-content",
)


def _response(profile, row_index, calls):
    response_id = f"response-{row_index}"
    tools = [
        (f"tool-{i}", call["name"], call["arguments"]) for i, call in enumerate(calls)
    ]
    base = {"id": response_id, "model": _MODEL}
    if profile == "openai-responses":
        return {
            **base,
            "object": "response",
            "status": "completed",
            "output": [
                {
                    "type": "reasoning",
                    "summary": [{"type": "summary_text", "text": _TEXT}],
                },
                {
                    "type": "message",
                    "role": "assistant",
                    "status": "completed",
                    "content": [{"type": "output_text", "text": _TEXT}],
                },
                *[
                    {
                        "type": "function_call",
                        "call_id": call_id,
                        "name": name,
                        "arguments": json.dumps(args),
                        "status": "completed",
                    }
                    for call_id, name, args in tools
                ],
            ],
        }
    if profile == "openai-chat-completions":
        return {
            **base,
            "object": "chat.completion",
            "choices": [
                {
                    "index": 0,
                    "finish_reason": "tool_calls" if tools else "stop",
                    "message": {
                        "role": "assistant",
                        "content": None if tools else _TEXT,
                        "tool_calls": [
                            {
                                "type": "function",
                                "id": call_id,
                                "function": {
                                    "name": name,
                                    "arguments": json.dumps(args),
                                },
                            }
                            for call_id, name, args in tools
                        ],
                    },
                }
            ],
        }
    if profile == "anthropic-messages":
        return {
            **base,
            "type": "message",
            "role": "assistant",
            "stop_reason": "tool_use" if tools else "end_turn",
            "content": [
                {"type": "thinking", "thinking": _TEXT},
                {"type": "text", "text": _TEXT},
                *[
                    {"type": "tool_use", "id": call_id, "name": name, "input": args}
                    for call_id, name, args in tools
                ],
            ],
        }
    return {
        "responseId": response_id,
        "modelVersion": _MODEL,
        "candidates": [
            {
                "finishReason": "STOP",
                "content": {
                    "role": "model",
                    "parts": [
                        {"thought": True, "text": _TEXT},
                        *[
                            {
                                "functionCall": {"name": name, "args": args},
                                "thoughtSignature": "opaque",
                            }
                            for _, name, args in tools
                        ],
                    ],
                },
            }
        ],
    }


def _archive(receipt, response):
    raw = json.dumps(response, ensure_ascii=False) + "\n"
    return {
        **receipt,
        "response_json": raw,
        "response_sha256": sha256(raw.encode()).hexdigest(),
    }


def _fixture(profile, category="parallel_multiple"):
    source = prepare_bfcl(_request(category))
    request = {
        "source": source,
        "expected_fingerprint": source["fingerprint"],
        "profile": profile,
        "model": _MODEL,
    }
    plan = plan_bfcl_provider(request)
    receipts = []
    for index, row in enumerate(plan["rows"]):
        calls = []
        if category != "irrelevance":
            calls = [
                {**_call(floor), "name": "rooms_lookup"}
                for floor in (index + 2, index + 1)
            ]
        response = _response(profile, index, calls)
        receipts.append(
            _archive(
                {
                    "row_id": row["row_id"],
                    "request_fingerprint": row["request_fingerprint"],
                },
                response,
            )
        )
    return (
        request,
        plan,
        {
            **request,
            "expected_plan_fingerprint": plan["fingerprint"],
            "dataset": "bfcl-provider-fixture",
            "eval_set": "provider-tool-calls",
            "threshold": 100,
            "responses": receipts[::-1],
        },
    )


class BfclProviderTests(unittest.TestCase):
    def test_real_wire_shapes_replay_parallel_calls_and_no_calls(self):
        for profile in _PROFILES:
            for category in ("parallel_multiple", "irrelevance"):
                with self.subTest(profile=profile, category=category):
                    _, plan, request = _fixture(profile, category)
                    packet = plan["rows"][0]
                    self.assertNotIn("expected", packet)
                    self.assertNotIn(b"ground_truth", encode_artifact(plan))
                    self.assertEqual(
                        packet["tool_names"], {"rooms_lookup": "rooms.lookup"}
                    )
                    binding = bind_bfcl_provider(request)
                    self.assertNotIn(_TEXT.encode(), encode_artifact(binding))
                    self.assertNotIn(b"thoughtSignature", encode_artifact(binding))
                    rows = binding["matrix"]["rows"]
                    self.assertEqual(
                        [row["row_id"] for row in rows],
                        [row["row_id"] for row in plan["rows"]],
                    )
                    self.assertEqual(
                        rows[0]["output"],
                        [] if category == "irrelevance" else [_call(2), _call(1)],
                    )
                    provenance = rows[0]["metadata"]["bfcl_provider"]
                    self.assertEqual(
                        provenance["request_fingerprint"], packet["request_fingerprint"]
                    )
                    self.assertEqual(
                        provenance["response_sha256"],
                        request["responses"][1]["response_sha256"],
                    )
                    run = execute_plan(binding["matrix"])
                    self.assertEqual(run["decision"], "pass")
                    self.assertTrue(verify_record(run)["verified"])
                    verify = {
                        "request": request,
                        "record": binding,
                        "expected_record_fingerprint": binding["fingerprint"],
                    }
                    self.assertTrue(verify_bfcl_provider(verify)["verified"])
                    modified = deepcopy(binding)
                    modified["matrix"]["rows"][0]["metadata"]["bfcl_provider"][
                        "response_id"
                    ] = "changed"
                    with self.assertRaisesRegex(
                        ArtifactError, "binding_replay_mismatch"
                    ):
                        verify_bfcl_provider({**verify, "record": modified})

    def test_aliases_preserve_literal_names_and_score_wrong_tools(self):
        prepare = _request()
        questions = [
            json.loads(line) for line in prepare["questions"]["text"].splitlines()
        ]
        for item in questions:
            tool = item["function"][0]
            item["function"].extend(
                [{**tool, "name": "rooms_lookup"}, {**tool, "name": "bfcl_fn_0"}]
            )
        source = prepare_bfcl({**prepare, "questions": _file(questions)})
        request, _, archived = _fixture("openai-responses")
        request = {
            **request,
            "source": source,
            "expected_fingerprint": source["fingerprint"],
        }
        plan = plan_bfcl_provider(request)
        self.assertEqual(
            plan["rows"][0]["tool_names"],
            {
                "bfcl_fn_1": "rooms.lookup",
                "rooms_lookup": "rooms_lookup",
                "bfcl_fn_0": "bfcl_fn_0",
            },
        )
        receipts = [
            {**receipt, "request_fingerprint": packet["request_fingerprint"]}
            for receipt, packet in zip(
                archived["responses"], reversed(plan["rows"]), strict=True
            )
        ]
        binding = bind_bfcl_provider(
            {
                **archived,
                **request,
                "expected_plan_fingerprint": plan["fingerprint"],
                "responses": receipts,
            }
        )
        results = execute_plan(binding["matrix"])["results"]
        self.assertEqual([result["passed"] for result in results], [False, False])
        self.assertEqual(
            [result["annotation"] for result in results],
            ["bfcl_tool_or_argument_mismatch"] * 2,
        )

    def test_pin_and_coverage_checks(self):
        _, plan, request = _fixture("openai-responses")
        one, two = request["responses"]
        for updates, error in (
            ({"expected_plan_fingerprint": "0" * 64}, "provider_plan_pin_mismatch"),
            ({"responses": [one]}, "row_coverage_mismatch"),
            ({"responses": [one, one]}, "row_coverage_mismatch"),
            (
                {
                    "responses": [
                        {
                            **one,
                            "request_fingerprint": plan["rows"][0][
                                "request_fingerprint"
                            ],
                        },
                        two,
                    ]
                },
                "provider_request_pin_mismatch",
            ),
            (
                {
                    "responses": [
                        {**one, "response_json": one["response_json"] + " "},
                        two,
                    ]
                },
                "provider_response_pin_mismatch",
            ),
            (
                {"responses": [_archive(one, json.loads(two["response_json"])), two]},
                "duplicate_bfcl_provider_response",
            ),
        ):
            with (
                self.subTest(error=error),
                self.assertRaisesRegex(ArtifactError, error),
            ):
                bind_bfcl_provider({**request, **updates})

    def test_refusals_incomplete_outputs_and_wrong_calls_fail_closed(self):
        variants = {
            "openai-responses": [
                {"status": "incomplete"},
                {
                    "output": [
                        {
                            "type": "message",
                            "role": "assistant",
                            "content": [{"type": "refusal", "refusal": _TEXT}],
                        }
                    ]
                },
                {"output": [{"type": "custom_tool_call"}]},
                {
                    "output": [
                        {
                            "type": "function_call",
                            "caller": {"type": "program", "caller_id": "program-0"},
                            "call_id": "tool-0",
                            "name": "rooms_lookup",
                            "arguments": "{}",
                        }
                    ]
                },
                {
                    "output": [
                        {
                            "type": "function_call",
                            "status": "completed",
                            "call_id": "tool-0",
                            "name": "rooms_lookup",
                            "arguments": '{"floor":2,"floor":3}',
                        }
                    ]
                },
            ],
            "openai-chat-completions": [
                {
                    "choices": [
                        {
                            "index": 0,
                            "finish_reason": "length",
                            "message": {"role": "assistant", "content": _TEXT},
                        }
                    ]
                },
                {"choices": [{}, {}]},
                {
                    "choices": [
                        {
                            "index": 0,
                            "finish_reason": "tool_calls",
                            "message": {"role": "assistant", "content": _TEXT},
                        }
                    ]
                },
            ],
            "anthropic-messages": [
                {"stop_reason": "pause_turn"},
                {"stop_reason": "refusal"},
                {"content": [{"type": "server_tool_use"}]},
                {
                    "stop_reason": "tool_use",
                    "content": [
                        {
                            "type": "tool_use",
                            "caller": {"type": "code_execution_20250825"},
                            "id": "tool-0",
                            "name": "rooms_lookup",
                            "input": {},
                        }
                    ],
                },
            ],
            "gemini-generate-content": [
                {"promptFeedback": {"blockReason": "SAFETY"}},
                {"candidates": []},
                {
                    "candidates": [
                        {
                            "finishReason": "STOP",
                            "content": {
                                "role": "model",
                                "parts": [{"executableCode": {"code": "fixture"}}],
                            },
                        }
                    ]
                },
            ],
        }
        for profile, cases in variants.items():
            _, _, request = _fixture(profile, "irrelevance")
            one, two = request["responses"]
            base = json.loads(one["response_json"])
            model_key = (
                "modelVersion" if profile == "gemini-generate-content" else "model"
            )
            for change in [*cases, {model_key: "unapproved-model"}]:
                with self.subTest(profile=profile, change=change):
                    with self.assertRaises(ArtifactError):
                        bind_bfcl_provider(
                            {
                                **request,
                                "responses": [_archive(one, {**base, **change}), two],
                            }
                        )

    def test_duplicate_calls_are_rejected_by_identity_before_scoring(self):
        _, _, request = _fixture("openai-responses")
        one, two = request["responses"]
        response = json.loads(one["response_json"])
        response["output"][-1]["call_id"] = response["output"][-2]["call_id"]
        with self.assertRaisesRegex(
            ArtifactError, "invalid_bfcl_provider_call_coverage"
        ):
            bind_bfcl_provider({**request, "responses": [_archive(one, response), two]})

    def test_authenticated_worker_matches_cli_and_advertises_routes(self):
        token = "open-evals-bfcl-provider-fixture-token"
        base_path = "/v1/imports/bfcl/provider/"
        with make_server(
            "127.0.0.1", 0, create_app(token), handler_class=QuietHandler
        ) as server:
            worker = threading.Thread(target=server.serve_forever)
            worker.start()
            try:
                origin = f"http://127.0.0.1:{server.server_port}"

                def fetch(path, data=None, key=token):
                    request = Request(
                        origin + path,
                        data=data,
                        headers={
                            "Authorization": "Bearer " + key,
                            "Content-Type": "application/json",
                        },
                    )
                    with urlopen(request, timeout=15) as response:
                        return json.load(response)

                def agree(action, value):
                    data = encode_artifact(value)
                    cli = subprocess.run(
                        [
                            sys.executable,
                            "-B",
                            "-m",
                            "open_evals_engine",
                            f"bfcl-provider-{action}",
                            "-",
                        ],
                        input=data,
                        capture_output=True,
                        timeout=15,
                        check=True,
                    )
                    result = json.loads(cli.stdout)
                    self.assertEqual(result, fetch(base_path + action, data))
                    return result

                routes = {
                    route["path"] for route in fetch("/v1/capabilities")["routes"]
                }
                self.assertTrue(
                    {base_path + action for action in ("plan", "bind", "verify")}
                    <= routes
                )
                plan_input, expected_plan, bind_input = _fixture("openai-responses")
                with self.assertRaises(HTTPError) as denied:
                    fetch(base_path + "plan", encode_artifact(plan_input), "invalid")
                self.assertEqual(denied.exception.code, 401)
                self.assertEqual(agree("plan", plan_input), expected_plan)
                binding = agree("bind", bind_input)
                self.assertTrue(
                    agree(
                        "verify",
                        {
                            "request": bind_input,
                            "record": binding,
                            "expected_record_fingerprint": binding["fingerprint"],
                        },
                    )["verified"]
                )
            finally:
                server.shutdown()
                worker.join()
