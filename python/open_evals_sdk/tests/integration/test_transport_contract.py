"""T2: authored payloads and responses; no service, sockets, or production data."""
from copy import deepcopy
import json
import unittest
from unittest.mock import MagicMock, patch
from urllib.error import HTTPError, URLError

from open_evals_sdk import OpenEvalsPythonClient


METHODS = ("submit_trace", "resolve_prompt", "record_exposure", "record_outcome")


class StatusOnlyResponse:
    def __init__(self, status=202):
        self.status = status
        self.closed = False

    def __enter__(self):
        return self

    def __exit__(self, *exception):
        self.closed = True

    def read(self, *_args):
        raise AssertionError("The Python SDK must not silently consume the response body")


class TransportContractTests(unittest.TestCase):
    def test_constructing_a_client_does_not_send_anything(self):
        with patch("open_evals_sdk.urllib.request.urlopen") as send:
            OpenEvalsPythonClient(endpoint="https://service.example.invalid", api_key="authored-fixture")
            send.assert_not_called()

    def test_all_methods_return_status_without_consuming_body_and_close_response(self):
        for method in METHODS:
            response = StatusOnlyResponse(status=204)
            with self.subTest(method=method), patch("open_evals_sdk.urllib.request.urlopen", return_value=response) as send:
                status = getattr(OpenEvalsPythonClient("https://service.example.invalid"), method)({"id": "fixture"})
                self.assertEqual(status, 204)
                self.assertTrue(response.closed)
                send.assert_called_once()

    def test_status_access_failure_closes_the_entered_response(self):
        class ResponseFailure:
            failure = RuntimeError("authored response failure")
            exception_seen = None

            def __enter__(self):
                return self

            def __exit__(self, error_type, error, traceback):
                self.exception_seen = error

            @property
            def status(self):
                raise self.failure

        response = ResponseFailure()
        with patch("open_evals_sdk.urllib.request.urlopen", return_value=response) as send:
            with self.assertRaises(RuntimeError) as caught:
                OpenEvalsPythonClient().submit_trace({})
            self.assertIs(caught.exception, response.failure)
            self.assertIs(response.exception_seen, response.failure)
            send.assert_called_once()

    def test_serialization_failures_happen_before_transport(self):
        cyclic = {}
        cyclic["self"] = cyclic
        for payload, error_type in (({"unsupported": {1, 2}}, TypeError),
                                    ({"unsupported": b"bytes"}, TypeError), (cyclic, ValueError)):
            with self.subTest(error_type=error_type.__name__), patch("open_evals_sdk.urllib.request.urlopen") as send:
                with self.assertRaises(error_type):
                    OpenEvalsPythonClient().submit_trace(payload)
                send.assert_not_called()

    def test_all_methods_reject_nonfinite_values_and_nonstring_object_keys(self):
        bad_values = (({"x": float("nan")}, ValueError), ({"x": float("inf")}, ValueError),
                      ({"x": float("-inf")}, ValueError), ({1: "first", "1": "second"}, TypeError),
                      ({None: "null key"}, TypeError), ({False: "boolean key"}, TypeError))
        for method in METHODS:
            for value, error_type in bad_values:
                with self.subTest(method=method, value=value), patch("open_evals_sdk.urllib.request.urlopen") as send:
                    with self.assertRaises(error_type):
                        getattr(OpenEvalsPythonClient(), method)({"input": [(value,)]})
                    send.assert_not_called()

    def test_payload_is_preserved_without_mutation_or_client_redaction(self):
        items = [0, False, None]
        payload = {"traceId": "authored-id", "input": {"label": "\u03bb", "items": items},
                   "metadata": {"email": "authored@example.invalid", "source_items": items}}
        original = deepcopy(payload)
        with patch("open_evals_sdk.urllib.request.urlopen", return_value=StatusOnlyResponse()) as send:
            OpenEvalsPythonClient("https://service.example.invalid").submit_trace(payload)
            request = send.call_args.args[0]
            self.assertEqual(json.loads(request.data.decode("utf-8")), original)
            self.assertEqual(request.data, json.dumps(original).encode("utf-8"))
        self.assertEqual(payload, original)

    def test_repeated_execution_identity_is_not_deduplicated_by_the_client(self):
        first = {"traceId": "same-authored-id", "output": "first"}
        second = {"traceId": "same-authored-id", "output": "second"}
        with patch("open_evals_sdk.urllib.request.urlopen", side_effect=[StatusOnlyResponse(201), StatusOnlyResponse(202)]) as send:
            client = OpenEvalsPythonClient("https://service.example.invalid")
            self.assertEqual(client.submit_trace(first), 201)
            self.assertEqual(client.submit_trace(second), 202)
            self.assertEqual(send.call_count, 2)
            requests = [call.args[0] for call in send.call_args_list]
            self.assertIsNot(requests[0], requests[1])
            self.assertEqual([json.loads(request.data) for request in requests], [first, second])

    def test_each_method_propagates_original_transport_errors_without_retry(self):
        for method in METHODS:
            errors = (URLError("authored connection failure"), TimeoutError("authored timeout"),
                      HTTPError("https://service.example.invalid", 503, "authored unavailable", {}, None))
            for error in errors:
                try:
                    with self.subTest(method=method, error=type(error).__name__), patch("open_evals_sdk.urllib.request.urlopen", side_effect=error) as send:
                        with self.assertRaises(type(error)) as caught:
                            getattr(OpenEvalsPythonClient(), method)({})
                        self.assertIs(caught.exception, error)
                        send.assert_called_once()
                finally:
                    if isinstance(error, HTTPError):
                        error.close()

    def test_enter_failure_propagates_without_a_retry(self):
        response = MagicMock()
        failure = OSError("authored response-enter failure")
        response.__enter__.side_effect = failure
        with patch("open_evals_sdk.urllib.request.urlopen", return_value=response) as send:
            with self.assertRaises(OSError) as caught:
                OpenEvalsPythonClient().submit_trace({})
            self.assertIs(caught.exception, failure)
            send.assert_called_once()
            response.__exit__.assert_not_called()


if __name__ == "__main__":
    unittest.main()
