"""Check frozen native HTTP requests and binding to captured request bytes."""

from __future__ import annotations

import json
import threading
import unittest
from hashlib import sha256
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
from wsgiref.simple_server import make_server

from open_evals_engine.artifacts import (
    ArtifactError,
    encode_artifact,
    execute_plan,
    verify_record,
)
from open_evals_engine.bfcl_provider import (
    bind_bfcl_provider,
    plan_bfcl_provider,
    verify_bfcl_provider,
)
from open_evals_engine.bfcl_requests import render_request
from test_bfcl import QuietHandler, _TOOL
from test_bfcl_provider import _PROFILES, _fixture

_GENERATION = {"request_model": "request-model-fixture", "max_output_tokens": 2000}


def _fixture_native(profile, category="parallel_multiple"):
    blind, _, archived = _fixture(profile, category)
    request = {**blind, "generation": _GENERATION}
    plan = plan_bfcl_provider(request)
    packets = {row["row_id"]: row for row in plan["rows"]}
    receipts = []
    for receipt in archived["responses"]:
        packet = packets[receipt["row_id"]]
        receipts.append(
            {
                **receipt,
                "request_fingerprint": packet["request_fingerprint"],
                "request_body_sha256": packet["request"]["body_sha256"],
            }
        )
    return (
        request,
        plan,
        {
            **archived,
            **request,
            "expected_plan_fingerprint": plan["fingerprint"],
            "responses": receipts,
        },
    )


class BfclRequestTests(unittest.TestCase):
    def test_receipts_without_a_native_request_retain_the_original_hashes(self):
        _, plan, request = _fixture("openai-responses")
        self.assertEqual(
            plan["fingerprint"],
            "8ec1e984c2a402b482f22c47fd29ac4f42fb83e8b127f0c46059b571b1f3154d",
        )
        self.assertEqual(
            bind_bfcl_provider(request)["fingerprint"],
            "6ce22eec3bac03a4608681f79ea1ce3ee76b24dd076a6fccc43e222aa27273dc",
        )

    def test_native_provider_request_shapes_and_recursive_parameter_conversions(self):
        messages = [
            {"role": "system", "content": "Assign rooms for the team."},
            {"role": "user", "content": "Salle A"},
            {"role": "user", "content": "Étage 2"},
            {"role": "assistant", "content": "I can check."},
            {"role": "user", "content": "Please do."},
        ]
        recursive = {
            "type": "tuple",
            "items": {
                "type": "dict",
                "properties": {
                    "label": {
                        "type": "any",
                        "description": "Reference label",
                        "optional": True,
                    },
                    "distances": {
                        "type": "array",
                        "items": {"type": "float"},
                        "minItems": 1,
                    },
                },
                "required": ["distances"],
            },
        }
        tool = {
            **_TOOL,
            "name": "rooms_lookup",
            "parameters": {
                "type": "dict",
                "properties": {"a": recursive},
                "required": ["a"],
            },
        }
        expected = {
            "type": "object",
            "properties": {
                "a": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "label": {
                                "type": "string",
                                "description": "Reference label",
                            },
                            "distances": {
                                "type": "array",
                                "items": {"type": "number"},
                                "minItems": 1,
                            },
                        },
                        "required": ["distances"],
                    },
                },
            },
            "required": ["a"],
        }
        for profile in _PROFILES:
            with self.subTest(profile=profile):
                packet = render_request(profile, _GENERATION, messages, [tool])
                raw = packet["body_json"].encode("utf-8")
                body = json.loads(raw)
                self.assertEqual(sha256(raw).hexdigest(), packet["body_sha256"])
                self.assertEqual(packet["method"], "POST")
                self.assertEqual(packet["headers"]["content-type"], "application/json")
                self.assertNotIn("ground_truth", packet["body_json"])
                self.assertEqual(encode_artifact(body), raw)
                if profile == "openai-responses":
                    self.assertEqual(urlsplit(packet["url"]).path, "/v1/responses")
                    self.assertEqual(body["input"], messages)
                    self.assertEqual(body["max_output_tokens"], 2000)
                    definition = body["tools"][0]
                    self.assertIs(definition["strict"], False)
                    parameters = definition["parameters"]
                elif profile == "openai-chat-completions":
                    self.assertEqual(
                        urlsplit(packet["url"]).path, "/v1/chat/completions"
                    )
                    self.assertEqual(body["messages"], messages)
                    self.assertEqual(body["max_completion_tokens"], 2000)
                    self.assertEqual(body["n"], 1)
                    definition = body["tools"][0]["function"]
                    self.assertIs(definition["strict"], False)
                    parameters = definition["parameters"]
                elif profile == "anthropic-messages":
                    self.assertEqual(urlsplit(packet["url"]).path, "/v1/messages")
                    self.assertEqual(
                        packet["headers"]["anthropic-version"], "2026-10-21"
                    )
                    self.assertEqual(
                        body["system"],
                        [{"type": "text", "text": messages[0]["content"]}],
                    )
                    self.assertEqual(body["messages"], messages[1:])
                    self.assertEqual(body["max_tokens"], 2000)
                    definition = body["tools"][0]
                    parameters = definition["input_schema"]
                else:
                    self.assertEqual(
                        urlsplit(packet["url"]).path,
                        "/v1/models/request-model-fixture:generateContent",
                    )
                    self.assertEqual(
                        body["contents"][0],
                        {
                            "role": "user",
                            "parts": [{"text": "Salle A"}, {"text": "Étage 2"}],
                        },
                    )
                    self.assertEqual(body["contents"][1]["role"], "model")
                    self.assertEqual(
                        body["systemInstruction"]["parts"],
                        [{"text": messages[0]["content"]}],
                    )
                    self.assertEqual(
                        body["generationConfig"],
                        {"maxOutputTokens": 2000, "candidateCount": 1},
                    )
                    definition = body["tools"][0]["functionDeclarations"][0]
                    parameters = definition["parametersJsonSchema"]
                self.assertEqual(definition["name"], "rooms_lookup")
                self.assertEqual(parameters, expected)
        self.assertTrue(recursive["items"]["properties"]["label"]["optional"])

    def test_changed_body_settings_or_missing_capture_hash_cannot_bind(self):
        _, plan, request = _fixture_native("openai-responses")
        receipt, remaining = request["responses"]
        with self.assertRaisesRegex(ArtifactError, "request_body_pin_mismatch"):
            bind_bfcl_provider(
                {
                    **request,
                    "responses": [
                        {**receipt, "request_body_sha256": "0" * 64},
                        remaining,
                    ],
                }
            )
        missing = {
            key: value for key, value in receipt.items() if key != "request_body_sha256"
        }
        with self.assertRaisesRegex(ArtifactError, "invalid_artifact_fields"):
            bind_bfcl_provider({**request, "responses": [missing, remaining]})
        with self.assertRaisesRegex(ArtifactError, "provider_plan_pin_mismatch"):
            bind_bfcl_provider(
                {**request, "generation": {**_GENERATION, "max_output_tokens": 10}}
            )
        changed = plan_bfcl_provider(
            {
                **{
                    key: request[key]
                    for key in ("source", "expected_fingerprint", "model", "profile")
                },
                "generation": {**_GENERATION, "temperature": 0},
            }
        )
        self.assertNotEqual(changed["fingerprint"], plan["fingerprint"])
        self.assertEqual(
            json.loads(changed["rows"][0]["request"]["body_json"])["temperature"], 0
        )

    def test_generation_configuration_and_message_constraints(self):
        request, _, _ = _fixture_native("gemini-generate-content")
        for profile, options in (
            (
                "gemini-generate-content",
                {**_GENERATION, "request_model": "models/invalid"},
            ),
            ("openai-responses", {**_GENERATION, "max_output_tokens": False}),
            ("openai-chat-completions", {**_GENERATION, "temperature": 3}),
            ("anthropic-messages", {**_GENERATION, "temperature": 0}),
            ("anthropic-messages", {**_GENERATION, "api_key": "fixture-secret"}),
        ):
            with self.subTest(profile=profile, options=options):
                with self.assertRaises(ArtifactError):
                    plan_bfcl_provider(
                        {**request, "profile": profile, "generation": options}
                    )
        messages = [
            {"role": "user", "content": "one"},
            {"role": "system", "content": "two"},
        ]
        with self.assertRaisesRegex(ArtifactError, "requires_leading_system_messages"):
            render_request("anthropic-messages", _GENERATION, messages, [])
        invalid_tool = {
            "name": "tool",
            "parameters": {"type": "dict", "$ref": "undeclared"},
        }
        with self.assertRaisesRegex(ArtifactError, "invalid_artifact_fields"):
            render_request(
                "openai-responses", _GENERATION, messages[:1], [invalid_tool]
            )

    def test_transport_capture_and_archive_replay_for_all_profiles(self):
        for profile in _PROFILES:
            for category in ("parallel_multiple", "irrelevance"):
                with self.subTest(profile=profile, category=category):
                    _, plan, request = _fixture_native(profile, category)
                    self.assertEqual(plan["schema"], "open-evals-bfcl-provider-plan-v2")
                    pending = {row["row_id"]: row for row in request["responses"]}
                    observed = {}

                    def provider(environ, start_response):
                        size = int(environ["CONTENT_LENGTH"])
                        body = environ["wsgi.input"].read(size)
                        row_id = environ["HTTP_X_FIXTURE_ROW"]
                        observed[row_id] = (environ["PATH_INFO"], body)
                        raw = pending[row_id]["response_json"].encode("utf-8")
                        start_response("200 OK", [("Content-Type", "application/json")])
                        return [raw]

                    with make_server(
                        "127.0.0.1", 0, provider, handler_class=QuietHandler
                    ) as server:
                        worker = threading.Thread(target=server.serve_forever)
                        worker.start()
                        try:
                            captures = []
                            for row in plan["rows"]:
                                wire = row["request"]
                                row_id = row["row_id"]
                                url_path = urlsplit(wire["url"]).path
                                send = Request(
                                    f"http://127.0.0.1:{server.server_port}{url_path}",
                                    method=wire["method"],
                                    headers={
                                        **wire["headers"],
                                        "X-Fixture-Row": row_id,
                                    },
                                    data=wire["body_json"].encode("utf-8"),
                                )
                                with urlopen(send, timeout=5) as response:
                                    received = response.read()
                                path, sent = observed[row_id]
                                self.assertEqual(path, url_path)
                                self.assertEqual(sent, send.data)
                                captures.append(
                                    {
                                        "row_id": row_id,
                                        "request_fingerprint": row[
                                            "request_fingerprint"
                                        ],
                                        "request_body_sha256": sha256(sent).hexdigest(),
                                        "response_json": received.decode("utf-8"),
                                        "response_sha256": sha256(received).hexdigest(),
                                    }
                                )
                        finally:
                            server.shutdown()
                            worker.join()
                    request["responses"] = captures
                    record = bind_bfcl_provider(request)
                    self.assertEqual(
                        record["schema"], "open-evals-bfcl-provider-binding-v2"
                    )
                    self.assertTrue(
                        verify_bfcl_provider(
                            {
                                "request": request,
                                "record": record,
                                "expected_record_fingerprint": record["fingerprint"],
                            }
                        )["verified"]
                    )
                    for row, capture in zip(
                        record["matrix"]["rows"], captures, strict=True
                    ):
                        self.assertEqual(
                            row["metadata"]["bfcl_provider"]["request_body_sha256"],
                            capture["request_body_sha256"],
                        )
                    result = execute_plan(record["matrix"])
                    self.assertEqual(result["decision"], "pass")
                    self.assertTrue(verify_record(result)["verified"])
