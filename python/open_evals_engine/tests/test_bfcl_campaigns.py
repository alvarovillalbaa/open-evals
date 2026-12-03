"""Prove dispatch claims, process recovery, and offline BFCL score replay."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from email.message import Message
from hashlib import sha256
from pathlib import Path
from types import SimpleNamespace
from urllib.request import Request, urlopen
from unittest.mock import patch
from wsgiref.simple_server import make_server

from open_evals_engine.artifacts import (
    ArtifactError,
    _fingerprint,
    encode_artifact,
    verify_record,
)
from open_evals_engine.bfcl_campaigns import run_bfcl_campaign, verify_bfcl_campaign
from open_evals_engine.bfcl_provider import bind_bfcl_provider
from open_evals_engine.bfcl_transport import connect_bfcl_transport
from open_evals_engine.worker_api import create_app
from test_bfcl import QuietHandler
from test_bfcl_provider import _TEXT
from test_bfcl_requests import _PROFILES, _fixture_native

_TRANSPORT_MODULE = """
from hashlib import sha256
import os
from urllib.request import Request, urlopen
from urllib.parse import urlsplit

def SEND(wire):
    body = wire["body_json"].encode()
    url = os.environ["BFCL_FIXTURE_ORIGIN"] + urlsplit(wire["url"]).path
    request = Request(url, data=body, headers=wire["headers"], method=wire["method"])
    with urlopen(request, timeout=15) as response:
        return sha256(body).hexdigest(), response.read()
"""


def _campaign_fixture(profile, transport="fixture"):
    _, plan, archive = _fixture_native(profile)
    request = {key: value for key, value in archive.items() if key != "responses"}
    return {**request, "transport": transport}, plan, archive["responses"]


class BfclCampaignTests(unittest.TestCase):
    def test_all_profiles_complete_with_the_archived_scoring_result(self):
        for profile in _PROFILES:
            with (
                self.subTest(profile=profile),
                tempfile.TemporaryDirectory() as directory,
            ):
                request, plan, responses = _campaign_fixture(profile)
                receipts = {row["request_body_sha256"]: row for row in responses}
                invocations = []

                def connect(name, provider):
                    self.assertEqual((name, provider), ("fixture", profile))

                    def send(wire):
                        digest = sha256(wire["body_json"].encode()).hexdigest()
                        invocations.append(digest)
                        return digest, receipts[digest]["response_json"].encode()

                    return send

                journal = Path(directory) / "journal.sqlite"
                start = run_bfcl_campaign(request, journal, 1, connect)
                self.assertEqual(
                    (start["status"], start["observed_rows"]), ("pending", 1)
                )
                result = run_bfcl_campaign(request, journal, 128, connect)
                self.assertEqual(
                    (result["status"], result["observed_rows"]), ("completed", 2)
                )
                self.assertEqual(
                    invocations, [row["request"]["body_sha256"] for row in plan["rows"]]
                )
                self.assertEqual(journal.stat().st_mode & 0o777, 0o600)
                self.assertNotIn(_TEXT.encode(), journal.read_bytes())
                retained = result["record"]
                archive = {
                    key: value for key, value in request.items() if key != "transport"
                }
                archived = bind_bfcl_provider({**archive, "responses": responses})
                self.assertEqual(
                    retained["binding_fingerprint"], archived["fingerprint"]
                )
                self.assertEqual(retained["run"]["decision"], "pass")
                self.assertTrue(verify_record(retained["run"])["verified"])
                self.assertNotIn(_TEXT.encode(), encode_artifact(retained))
                self.assertTrue(
                    verify_bfcl_campaign(
                        {
                            "campaign": request,
                            "record": retained,
                            "expected_record_fingerprint": retained["fingerprint"],
                        }
                    )["verified"]
                )
                falsified = {
                    **{
                        key: value
                        for key, value in retained.items()
                        if key != "fingerprint"
                    },
                    "run": {**retained["run"], "decision": "hard_fail"},
                }
                falsified["fingerprint"] = _fingerprint(falsified)
                with self.assertRaisesRegex(ArtifactError, "campaign_replay_mismatch"):
                    verify_bfcl_campaign(
                        {
                            "campaign": request,
                            "record": falsified,
                            "expected_record_fingerprint": falsified["fingerprint"],
                        }
                    )
                with self.assertRaisesRegex(ArtifactError, "journal_pin_mismatch"):
                    run_bfcl_campaign({**request, "threshold": 50}, journal, 1, connect)
                repeated = run_bfcl_campaign(
                    request,
                    journal,
                    128,
                    lambda *_: self.fail("unexpected transport setup"),
                )
                self.assertEqual(repeated, result)

    def test_failed_transport_or_modified_sent_body_keeps_one_outstanding_claim(self):
        request, plan, responses = _campaign_fixture("openai-responses")
        for fail in ("connection", "body_change"):
            with self.subTest(fail=fail), tempfile.TemporaryDirectory() as directory:

                def send(_wire):
                    if fail == "connection":
                        raise ConnectionError("provider echoed a secret")
                    return "0" * 64, responses[0]["response_json"].encode()

                journal = Path(directory) / "journal.sqlite"
                blocked = run_bfcl_campaign(request, journal, 128, lambda *_: send)
                self.assertEqual(blocked["status"], "reconciliation_required")
                self.assertEqual(
                    blocked["outstanding_row_id"], plan["rows"][0]["row_id"]
                )
                self.assertEqual(blocked["observed_rows"], 0)
                self.assertNotIn("secret", str(blocked))
                resumed = run_bfcl_campaign(
                    request, journal, 128, lambda *_: self.fail("unexpected redispatch")
                )
                self.assertEqual(
                    resumed["outstanding_row_id"], blocked["outstanding_row_id"]
                )

    def test_native_transport_sends_canonical_body_with_the_profile_credential(self):
        vars_for_profile = {
            "openai-responses": ("OPENAI_API_KEY", "authorization", "Bearer wire-test"),
            "openai-chat-completions": (
                "OPENAI_API_KEY",
                "authorization",
                "Bearer wire-test",
            ),
            "anthropic-messages": ("ANTHROPIC_API_KEY", "x-api-key", "wire-test"),
            "gemini-generate-content": (
                "GEMINI_API_KEY",
                "x-goog-api-key",
                "wire-test",
            ),
        }
        for profile, (name, header, expected) in vars_for_profile.items():
            with self.subTest(profile=profile):
                _, plan, _ = _campaign_fixture(profile)
                wire = plan["rows"][0]["request"]
                with (
                    patch.dict(os.environ, {name: "wire-test"}, clear=True),
                    patch("open_evals_engine.bfcl_transport.build_opener") as build,
                ):
                    headers = Message()
                    headers.add_header(
                        "content-type", "application/json; charset=utf-8"
                    )
                    opened = build.return_value.open
                    opened.return_value.__enter__.return_value = SimpleNamespace(
                        status=200, headers=headers, read=lambda _: b"{}"
                    )
                    send = connect_bfcl_transport("native", profile)
                    self.assertEqual(send(wire), (wire["body_sha256"], b"{}"))
                    sent = opened.call_args.args[0]
                    self.assertEqual(sent.full_url, wire["url"])
                    self.assertEqual(sent.get_method(), "POST")
                    self.assertEqual(sent.data, wire["body_json"].encode())
                    actual_headers = {
                        key.lower(): value for key, value in sent.header_items()
                    }
                    self.assertEqual(actual_headers[header], expected)
                    for key, value in wire["headers"].items():
                        self.assertEqual(actual_headers[key], value)
                    self.assertIsNone(
                        build.call_args.args[0].redirect_request(
                            None, None, 302, "", {}, "https://other.example"
                        )
                    )

    def test_process_death_leaves_a_reconcilable_receipt_and_prevents_duplicate_send(
        self,
    ):
        campaign, plan, responses = _campaign_fixture(
            "openai-responses", "bfcl_test_transport"
        )
        received = []
        observed = threading.Event()
        release = threading.Event()
        by_hash = {receipt["request_body_sha256"]: receipt for receipt in responses}

        def app(environ, start_response):
            raw = environ["wsgi.input"].read(int(environ["CONTENT_LENGTH"]))
            body_hash = sha256(raw).hexdigest()
            received.append(body_hash)
            if len(received) == 2:
                observed.set()
                release.wait(timeout=15)
            start_response("200 OK", [("Content-Type", "application/json")])
            return [by_hash[body_hash]["response_json"].encode()]

        with (
            tempfile.TemporaryDirectory() as directory,
            make_server("127.0.0.1", 0, app, handler_class=QuietHandler) as server,
        ):
            path = Path(directory)
            (path / "bfcl_test_transport.py").write_text(_TRANSPORT_MODULE)
            journal = path / "journal.sqlite"
            campaign_file = path / "campaign.json"
            campaign_file.write_bytes(encode_artifact(campaign))
            env = {
                **os.environ,
                "PYTHONPATH": os.pathsep.join(
                    [directory, os.environ.get("PYTHONPATH", "")]
                ),
                "BFCL_FIXTURE_ORIGIN": f"http://127.0.0.1:{server.server_port}",
            }
            prefix = [sys.executable, "-B", "-P", "-m", "open_evals_engine"]
            command = [
                *prefix,
                "bfcl-campaign-run",
                str(campaign_file),
                "--execute",
                "--journal",
                str(journal),
                "--max-rows",
                "1",
                "--transport-module",
                "bfcl_test_transport",
            ]
            worker = threading.Thread(target=server.serve_forever)
            worker.start()
            interrupted = None
            try:
                first = subprocess.run(
                    command, env=env, capture_output=True, timeout=10, check=True
                )
                self.assertEqual(json.loads(first.stdout)["status"], "pending")
                interrupted = subprocess.Popen(
                    command, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE
                )
                self.assertTrue(observed.wait(timeout=10))
                busy = subprocess.run(command, env=env, capture_output=True, timeout=10)
                self.assertEqual(
                    (busy.returncode, busy.stderr.strip()),
                    (2, b"bfcl_campaign_journal_busy"),
                )
                interrupted.kill()
                interrupted.communicate(timeout=5)
                self.assertNotEqual(interrupted.returncode, 0)
                release.set()
                resumed = subprocess.run(
                    command, env=env, capture_output=True, timeout=10
                )
                self.assertEqual(resumed.returncode, 4)
                state = json.loads(resumed.stdout)
                self.assertEqual(state["status"], "reconciliation_required")
                self.assertEqual(state["observed_rows"], 1)
                self.assertEqual(state["outstanding_row_id"], plan["rows"][1]["row_id"])
                repair = {
                    "campaign": campaign,
                    "receipt": by_hash[received[1]],
                }
                reconciled = subprocess.run(
                    [
                        *prefix,
                        "bfcl-campaign-reconcile",
                        "-",
                        "--journal",
                        str(journal),
                    ],
                    env=env,
                    input=encode_artifact(repair),
                    capture_output=True,
                    timeout=10,
                    check=True,
                )
                result = json.loads(reconciled.stdout)
                self.assertEqual(result["status"], "completed")
                self.assertEqual(len(received), 2)
                self.assertNotIn(_TEXT.encode(), journal.read_bytes())
            finally:
                release.set()
                if interrupted is not None and interrupted.poll() is None:
                    interrupted.kill()
                    interrupted.communicate(timeout=5)
                server.shutdown()
                worker.join()

        record = result["record"]
        verification = {
            "campaign": campaign,
            "record": record,
            "expected_record_fingerprint": record["fingerprint"],
        }
        token = "open-evals-bfcl-campaign-fixture-token"
        with make_server(
            "127.0.0.1", 0, create_app(token), handler_class=QuietHandler
        ) as worker:
            service = threading.Thread(target=worker.serve_forever)
            service.start()
            try:
                query = Request(
                    f"http://127.0.0.1:{worker.server_port}/v1/imports/bfcl/campaign/verify",
                    data=encode_artifact(verification),
                    headers={
                        "Content-Type": "application/json",
                        "Authorization": f"Bearer {token}",
                    },
                )
                with urlopen(query, timeout=10) as response:
                    self.assertEqual(
                        json.load(response), verify_bfcl_campaign(verification)
                    )
            finally:
                worker.shutdown()
                service.join()
