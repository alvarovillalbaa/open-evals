"""Exercise SDK request construction and response handling with authored HTTP replies."""

from email.message import Message
from io import BytesIO
import json
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

from open_evals_sdk import OpenEvalsPythonClient, WorkspaceResponse


ENDPOINT = "https://workspace.example.invalid"
SESSION = "workspace-session=fixture"
RUN_ID = "00000000-0000-4000-8000-000000000001"


class WorkspaceReply(BytesIO):
    def __init__(self, status, body, *, content_type="application/json", replayed=None):
        super().__init__(body)
        self.status = status
        self.headers = Message()
        self.headers["Content-Type"] = content_type
        if replayed is not None:
            self.headers["X-Open-Evals-Replayed"] = replayed


class WorkspaceRequestContractTests(unittest.TestCase):
    def test_graph_calls_preserve_request_roles_and_original_response_bytes(self):
        draft = {"runId": RUN_ID, "rowId": "authored-row"}
        compare = {"runs": [RUN_ID]}
        artifact = b'{ "passed": false }\n'
        running = b'{"state":"running"}'
        report = b'{ "decision": "fail" }\n'
        replies = [WorkspaceReply(202, running), WorkspaceReply(200, artifact, replayed="true"),
                   WorkspaceReply(200, report, replayed="false")]
        client = OpenEvalsPythonClient(ENDPOINT + "/", api_key="fixture-project-key")
        with patch("open_evals_sdk.urllib.request.build_opener") as make_opener:
            send = make_opener.return_value.open
            send.side_effect = replies
            self.assertEqual(client.start_system_run(draft, session_cookie=SESSION), WorkspaceResponse(202, running))
            self.assertEqual(client.get_system_run(RUN_ID, session_cookie=SESSION), WorkspaceResponse(200, artifact, True))
            self.assertEqual(client.compare_system_runs(compare, session_cookie=SESSION), WorkspaceResponse(200, report, False))

        self.assertEqual(send.call_count, 3)
        expected = [("POST", "", draft), ("GET", f"/{RUN_ID}", None), ("POST", "/compare", compare)]
        for call, (method, suffix, payload) in zip(send.call_args_list, expected, strict=True):
            request, = call.args
            with self.subTest(method=method, suffix=suffix):
                self.assertEqual(request.get_method(), method)
                self.assertEqual(request.full_url, ENDPOINT + "/api/v1/system-runs" + suffix)
                self.assertEqual(request.get_header("Cookie"), SESSION)
                self.assertIsNone(request.get_header("Authorization"))
                if payload is None:
                    self.assertIsNone(request.data)
                    self.assertIsNone(request.get_header("Content-type"))
                else:
                    self.assertEqual(json.loads(request.data), payload)
                    self.assertEqual(request.get_header("Content-type"), "application/json")
        self.assertTrue(all(reply.closed for reply in replies))

    def test_eval_checks_response_envelope_and_reads_at_most_cap_plus_one(self):
        limit = 4 * 1024 * 1024
        exact = b"{}" + b" " * (limit - 2)
        client = OpenEvalsPythonClient(ENDPOINT)
        cases = ((WorkspaceReply(201, exact), limit + 1, None),
                 (WorkspaceReply(201, exact + b"  "), limit + 1, "eval_response_too_large"),
                 (WorkspaceReply(201, b"<html>", content_type="text/html"), None, "eval_response_invalid"),
                 (WorkspaceReply(202, b"{}"), None, "eval_response_invalid"))
        for reply, read_size, error in cases:
            with (self.subTest(status=reply.status, error=error),
                  patch.object(reply, "read", wraps=reply.read) as read,
                  patch("open_evals_sdk.urllib.request.build_opener") as make_opener):
                send = make_opener.return_value.open
                send.return_value = reply
                if error is None:
                    self.assertEqual(client.evaluate({}), exact)
                else:
                    with self.assertRaisesRegex(ValueError, error):
                        client.evaluate({})
                if read_size is None:
                    read.assert_not_called()
                else:
                    read.assert_called_once_with(read_size)
                self.assertTrue(reply.closed)
                send.assert_called_once()

    def test_graph_conflict_is_propagated_without_a_second_request(self):
        error = HTTPError(ENDPOINT, 409, "authored conflict", None, None)
        self.addCleanup(error.close)
        with patch("open_evals_sdk.urllib.request.build_opener") as make_opener:
            send = make_opener.return_value.open
            send.side_effect = error
            with self.assertRaises(HTTPError) as caught:
                OpenEvalsPythonClient(ENDPOINT).start_system_run({"runId": RUN_ID}, session_cookie=SESSION)
            self.assertIs(caught.exception, error)
            send.assert_called_once()
