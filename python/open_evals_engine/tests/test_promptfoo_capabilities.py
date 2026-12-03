"""Exercise the shared Promptfoo check at the host and portable entry points."""

import json
import subprocess
import sys
import unittest
from threading import Thread
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from wsgiref.simple_server import make_server

from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.promptfoo_capabilities import (
    REQUEST_SCHEMA,
    check_promptfoo_capabilities,
    promptfoo_supports,
)
from open_evals_engine.worker_api import create_app
from test_artifacts import TOKEN, QuietHandler


def fixture():
    return {
        "schema": REQUEST_SCHEMA,
        "declared_version": "0.124.0",
        "runtime_version": "0.121.17",
        "assertions": ["equals", "agent-rubric", "undeclared"],
    }


class PromptfooCapabilityTests(unittest.TestCase):
    def test_observed_release_and_all_requested_assertions_are_required(self):
        request = fixture()
        result = check_promptfoo_capabilities(request)
        self.assertEqual(result["decision"], "fail")
        self.assertEqual(
            result["reasons"],
            ["promptfoo_runtime_version_mismatch", "promptfoo_assertion_not_supported"],
        )
        self.assertEqual(
            [item["supported"] for item in result["assertions"]], [True, False, False]
        )
        self.assertIsNone(result["assertions"][-1]["minimum_version"])
        self.assertTrue(promptfoo_supports("agent-rubric", "0.123.0"))
        stable = {
            **request,
            "runtime_version": "0.124.0",
            "assertions": ["equals", "agent-rubric"],
        }
        self.assertEqual(check_promptfoo_capabilities(stable)["decision"], "pass")
        for version in ("^0.124.0", "0.124.0-beta.1", "0.124.00"):
            with self.subTest(version=version):
                with self.assertRaisesRegex(ArtifactError, "invalid_promptfoo_release"):
                    check_promptfoo_capabilities(
                        {**request, "runtime_version": version}
                    )

    def test_cli_and_authenticated_worker_return_the_same_failure_artifact(self):
        raw = encode_artifact(fixture())
        result = subprocess.run(
            [
                sys.executable,
                "-P",
                "-B",
                "-m",
                "open_evals_engine",
                "promptfoo-capabilities",
                "-",
            ],
            input=raw,
            capture_output=True,
            timeout=20,
            check=False,
        )
        self.assertEqual(result.returncode, 3, result.stderr)
        self.assertEqual(
            json.loads(result.stdout), check_promptfoo_capabilities(fixture())
        )
        with make_server(
            "127.0.0.1", 0, create_app(TOKEN), handler_class=QuietHandler
        ) as server:
            thread = Thread(target=server.serve_forever)
            thread.start()
            try:
                url = f"http://127.0.0.1:{server.server_port}/v1/promptfoo/capabilities"
                headers = {"Content-Type": "application/json"}
                with self.assertRaises(HTTPError) as error:
                    urlopen(Request(url, data=raw, headers=headers), timeout=20)
                self.assertEqual(error.exception.code, 401)
                error.exception.close()
                headers["Authorization"] = f"Bearer {TOKEN}"
                with urlopen(
                    Request(url, data=raw, headers=headers), timeout=20
                ) as response:
                    self.assertEqual(response.read(), result.stdout)
            finally:
                server.shutdown()
                thread.join()
