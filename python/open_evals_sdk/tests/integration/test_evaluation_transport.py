"""Exercise the workspace SDK over loopback with an authored response."""

import json
import unittest
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from unittest.mock import patch
from urllib.error import HTTPError

from open_evals_sdk import OpenEvalsPythonClient, WorkspaceResponse

PAYLOAD = {"schemaVersion": "workspace-engine-run-request-v2", "runId": "fixture", "outputs": []}
SESSION_COOKIE = "workspace-session=fixture; sb-auth-token.0=opaque"
ARTIFACT = b'{ "runId": "fixture", "passed": false }\n'


@contextmanager
def loopback(responses):
    requests = []
    replies = iter(responses)

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            requests.append((self.path, self.headers, json.loads(body)))
            self._reply()

        def do_GET(self):
            requests.append((self.path, self.headers, None))
            self._reply()

        def _reply(self):
            status, headers, content = next(replies)
            self.send_response(status)
            for name, value in headers.items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(content)

        def log_message(self, *_args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", requests
        finally:
            server.shutdown()
            thread.join()


class WorkspaceEvaluationTransportTests(unittest.TestCase):
    def test_evaluation_preserves_completed_and_replayed_artifact_bytes(self):
        headers = {"Content-Type": "application/json; charset=utf-8"}
        replies = [(201, headers, ARTIFACT), (200, {**headers, "X-Open-Evals-Replayed": "true"}, ARTIFACT)]
        with loopback(replies) as (endpoint, requests):
            client = OpenEvalsPythonClient(endpoint + "/", "fixture-project-key")
            self.assertEqual(client.evaluate(PAYLOAD, session_cookie=SESSION_COOKIE), ARTIFACT)
            self.assertEqual(client.evaluate(PAYLOAD, session_cookie=SESSION_COOKIE), ARTIFACT)
        self.assertEqual(len(requests), 2)
        for path, headers, payload in requests:
            self.assertEqual(path, "/api/v1/eval-runs")
            self.assertEqual(headers["Cookie"], SESSION_COOKIE)
            self.assertIsNone(headers["Authorization"])
            self.assertEqual(headers.get_content_type(), "application/json")
            self.assertEqual(payload, PAYLOAD)

    def test_redirect_and_authorization_failure_are_exposed_without_retry(self):
        replies = [(302, {"Location": "/unexpected"}, b""), (403, {"Content-Type": "application/json"}, b"{}")]
        with loopback(replies) as (endpoint, requests):
            client = OpenEvalsPythonClient(endpoint)
            for status in (302, 403):
                with self.assertRaises(HTTPError) as error:
                    client.evaluate(PAYLOAD, session_cookie=SESSION_COOKIE)
                self.assertEqual(error.exception.code, status)
                error.exception.close()
        self.assertEqual([request[0] for request in requests], ["/api/v1/eval-runs"] * 2)

    def test_rejects_invalid_credentials_endpoints_and_payloads_before_io(self):
        with patch("urllib.request.build_opener") as opener:
            for endpoint in (
                "http://remote.invalid", "http://[::1].remote.invalid",
                "https://user@service.invalid", "https://service.invalid/?q=1",
            ):
                with self.subTest(endpoint=endpoint), self.assertRaisesRegex(ValueError, "eval_(endpoint_invalid|session_requires_https)"):
                    OpenEvalsPythonClient(endpoint).evaluate(PAYLOAD, session_cookie=SESSION_COOKIE)
            client = OpenEvalsPythonClient("https://service.invalid")
            for cookie in ("", "a=x\r\nnew: header", "a=x; a=y", "a=" + "b" * (16 * 1024)):
                with self.assertRaisesRegex(ValueError, "eval_session_cookie_invalid"):
                    client.evaluate(PAYLOAD, session_cookie=cookie)
            with self.assertRaises(ValueError):
                client.evaluate({"outputs": [float("inf")]}, session_cookie=SESSION_COOKIE)
            opener.assert_not_called()

    def test_local_mode_omits_credentials_and_checks_the_artifact_envelope(self):
        replies = [
            (201, {"Content-Type": "application/json"}, ARTIFACT),
            (201, {"Content-Type": "text/html"}, b"<!DOCTYPE html>"),
            (201, {"Content-Type": "application/json"}, b" " * (4 * 1024 * 1024 + 1)),
        ]
        with loopback(replies) as (endpoint, requests):
            client = OpenEvalsPythonClient(endpoint, api_key="fixture-project-key")
            self.assertEqual(client.evaluate(PAYLOAD), ARTIFACT)
            with self.assertRaisesRegex(ValueError, "eval_response_invalid"):
                client.evaluate(PAYLOAD)
            with self.assertRaisesRegex(ValueError, "eval_response_too_large"):
                client.evaluate(PAYLOAD)
        self.assertEqual(len(requests), 3)
        for _, headers, _ in requests:
            self.assertIsNone(headers["Cookie"])
            self.assertIsNone(headers["Authorization"])

    def test_graph_lifecycle_preserves_status_original_bytes_and_replay_metadata(self):
        run_id = "00000000-0000-4000-8000-000000000001"
        draft = {"schemaVersion": "workspace-system-run-request-v2", "runId": run_id, "rowId": "row",
                 "datasetVersionId": "dataset", "systemId": "fixture", "bindingFingerprint": "a" * 64,
                 "expectedInputFingerprint": "b" * 64}
        running = json.dumps({"runId": run_id, "state": "running"}).encode()
        report = b'{ "decision": "fail", "fingerprint": "report" }\n'
        release = {"schemaVersion": "workspace-system-release-request-v1", "runs": []}
        headers = {"Content-Type": "application/json"}
        replies = [(201, {**headers, "X-Open-Evals-Replayed": "false"}, ARTIFACT),
                   (202, headers, running), (200, headers, running),
                   (200, {**headers, "X-Open-Evals-Replayed": "true"}, ARTIFACT), (200, headers, report),
                   (409, headers, running), (302, {"Location": "/unexpected"}, b"")]
        with loopback(replies) as (endpoint, requests):
            client = OpenEvalsPythonClient(endpoint, api_key="unrelated-project-key")
            self.assertEqual(client.start_system_run(draft, session_cookie=SESSION_COOKIE),
                             WorkspaceResponse(201, ARTIFACT, False))
            self.assertEqual(client.start_system_run(draft, session_cookie=SESSION_COOKIE), WorkspaceResponse(202, running))
            self.assertEqual(client.get_system_run(run_id, session_cookie=SESSION_COOKIE), WorkspaceResponse(200, running))
            self.assertEqual(client.start_system_run(draft, session_cookie=SESSION_COOKIE), WorkspaceResponse(200, ARTIFACT, True))
            self.assertEqual(client.compare_system_runs(release, session_cookie=SESSION_COOKIE), WorkspaceResponse(200, report))
            for operation, status in (
                (lambda: client.start_system_run(draft, session_cookie=SESSION_COOKIE), 409),
                (lambda: client.get_system_run(run_id, session_cookie=SESSION_COOKIE), 302),
            ):
                with self.assertRaises(HTTPError) as error:
                    operation()
                self.assertEqual(error.exception.code, status)
                error.exception.close()
            for invalid in ("..", "compare", run_id + "?other=true"):
                with self.assertRaisesRegex(ValueError, "system_run_id_invalid"):
                    client.get_system_run(invalid, session_cookie=SESSION_COOKIE)
        graph_path = "/api/v1/system-runs"
        self.assertEqual([(path, body) for path, _, body in requests], [
            (graph_path, draft), (graph_path, draft), (f"{graph_path}/{run_id}", None), (graph_path, draft),
            (f"{graph_path}/compare", release), (graph_path, draft), (f"{graph_path}/{run_id}", None),
        ])
        for _, headers, _ in requests:
            self.assertEqual(headers["Cookie"], SESSION_COOKIE)
            self.assertIsNone(headers["Authorization"])
