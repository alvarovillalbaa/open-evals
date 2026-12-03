import json
import os
import subprocess
import sys
import unittest
from copy import deepcopy
from hashlib import sha256
from http.client import HTTPConnection
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from unittest.mock import patch
from wsgiref.simple_server import WSGIRequestHandler, make_server

from open_evals_engine.__main__ import main
from open_evals_engine.artifacts import (
    ArtifactError,
    encode_artifact,
    execute_plan,
    verify_record,
)
from open_evals_engine.evaluators.execution import execute_metric
from open_evals_engine.evaluators.semantic import SemanticEvidenceError
from open_evals_engine.openai_embeddings import capture_openai_embedding_pair
from open_evals_engine.worker_api import create_app

MODEL = "fixture-embedding-model"
TOKEN = "embedding-worker-fixture-token-only"
BINDING = {
    "provider": "openai",
    "model": MODEL,
    "dimensions": 2,
    "revision_sha256": "a" * 64,
}
CAPTURE = {
    "schema": "open-evals-embedding-capture-v1",
    "binding": BINDING,
    "output": "The transfer is confirmed for Friday.",
    "reference": "Friday transfer confirmed.",
}
METRIC_ID = "embedding_cosine_from_vectors"


def response():
    return {
        "object": "list",
        "model": MODEL,
        "data": [
            {"object": "embedding", "index": 1, "embedding": [0, 5]},
            {"object": "embedding", "index": 0, "embedding": [3, 4]},
        ],
        "usage": {"prompt_tokens": 17, "total_tokens": 17},
    }


def receipt():
    return capture_openai_embedding_pair(
        CAPTURE,
        load_api_key=lambda: "fixture-key",
        transport=lambda _payload, _key: (
            "req_embeddings_fixture",
            encode_artifact(response()),
        ),
    )


class QuietHandler(WSGIRequestHandler):
    def log_message(self, *_args):
        pass


class EmbeddingEvidenceTests(unittest.TestCase):
    def test_capture_study_cli_checks_projection_pin_before_loading_the_selected_pair(self):
        candidate = {**CAPTURE, "output": "Le virement est confirmé. ✅"}
        projection = {
            "schema": "open-evals-scenario-study-embedding-inputs-v1",
            "planFingerprint": "f" * 64,
            "sourceFingerprints": {"baseline": "a" * 64, "candidate": "b" * 64},
            "gates": [{
                "id": "similarity",
                "baseline": {"runId": "before", "turns": [{"turn": 2, "targetSequence": 10}], "capture": CAPTURE},
                "candidate": {"runId": "after", "turns": [{"turn": 2, "targetSequence": 10}], "capture": candidate},
            }],
        }
        pin = sha256(encode_artifact(projection)).hexdigest()
        projection["fingerprint"] = pin
        with TemporaryDirectory() as directory:
            source = Path(directory) / "projection.json"
            destination = Path(directory) / "receipt.json"
            args = [
                "open-evals", "embeddings-capture", str(source), "--execute",
                "--out", str(destination), "--projection-fingerprint", pin,
                "--study-gate", "similarity", "--study-arm", "candidate",
            ]
            source.write_bytes(encode_artifact({**projection, "planFingerprint": "e" * 64}))
            with (
                patch.object(sys, "argv", args),
                patch.dict(os.environ, {"OPENAI_API_KEY": "fixture-key"}),
                patch("open_evals_engine.openai_embeddings.HTTPSConnection") as client,
            ):
                self.assertEqual(main(), 2)
                client.assert_not_called()
                self.assertFalse(destination.exists())
                source.write_bytes(encode_artifact(projection))
                connection = client.return_value
                wire = connection.getresponse.return_value.__enter__.return_value
                wire.status = 200
                wire.getheader.return_value = "req_study_embedding"
                wire.read.return_value = encode_artifact(response())
                self.assertEqual(main(), 0)
            client.assert_called_once()
            connection.request.assert_called_once()
            self.assertEqual(json.loads(connection.request.call_args.kwargs["body"])["input"],
                             [candidate["output"], candidate["reference"]])
            stored = json.loads(destination.read_bytes())
            self.assertEqual(stored["output_sha256"], sha256(candidate["output"].encode("utf-8")).hexdigest())
            self.assertEqual(destination.stat().st_mode & 0o777, 0o600)

    def test_capture_command_uses_one_indexed_batch_and_writes_private_evidence(self):
        with TemporaryDirectory() as temporary:
            destination = Path(temporary) / "receipt.json"
            request_file = Path(temporary) / "capture.json"
            request_file.write_bytes(encode_artifact(CAPTURE))
            argv = [
                "open-evals",
                "embeddings-capture",
                str(request_file),
                "--execute",
                "--out",
                str(destination),
            ]
            with (
                patch.object(sys, "argv", argv),
                patch.dict(os.environ, {"OPENAI_API_KEY": "fixture-key"}),
                patch("open_evals_engine.openai_embeddings.HTTPSConnection") as client,
            ):
                connection = client.return_value
                wire = connection.getresponse.return_value.__enter__.return_value
                wire.status = 200
                wire.getheader.return_value = "req_embeddings_fixture"
                wire.read.return_value = encode_artifact(response())
                self.assertEqual(main(), 0)
                self.assertEqual(main(), 2)
            client.assert_called_once_with("api.openai.com", timeout=20)
            connection.request.assert_called_once()
            args, kwargs = connection.request.call_args
            self.assertEqual(args, ("POST", "/v1/embeddings"))
            self.assertEqual(
                json.loads(kwargs["body"]),
                {
                    "model": MODEL,
                    "dimensions": 2,
                    "encoding_format": "float",
                    "input": [CAPTURE["output"], CAPTURE["reference"]],
                },
            )
            wire.getheader.assert_called_once_with("x-request-id")
            self.assertEqual(destination.stat().st_mode & 0o777, 0o600)
            self.assertEqual(json.loads(destination.read_bytes()), receipt())
            for withheld in (CAPTURE["output"], CAPTURE["reference"], "fixture-key"):
                self.assertNotIn(withheld.encode(), destination.read_bytes())

    def test_capture_rejects_openai_drift_and_requires_a_valid_binding_before_credentials(
        self,
    ):
        for change in (
            {"model": "other-model"},
            {"data": [response()["data"][0]] * 2},
            {"usage": {"prompt_tokens": True}},
        ):
            with self.subTest(change=change), self.assertRaises(ArtifactError):
                capture_openai_embedding_pair(
                    CAPTURE,
                    load_api_key=lambda: "fixture-key",
                    transport=lambda _payload, _key: (
                        "req_embeddings_fixture",
                        encode_artifact({**response(), **change}),
                    ),
                )
        with self.assertRaisesRegex(ArtifactError, "invalid_embedding_binding"):
            capture_openai_embedding_pair(
                {**CAPTURE, "binding": {**BINDING, "dimensions": False}},
                load_api_key=lambda: self.fail(
                    "Credential accessed for invalid capture"
                ),
            )

    def test_cosine_rejects_mismatched_text_or_binding_and_invalid_vectors(self):
        original = receipt()
        params = {
            "reference": CAPTURE["reference"],
            "binding": BINDING,
            "receipt": original,
        }
        outcome = execute_metric(
            METRIC_ID, CAPTURE["output"], {**params, "threshold": 0.85}
        )
        self.assertAlmostEqual(outcome.score, 0.8)
        self.assertFalse(outcome.passed)
        self.assertEqual(outcome.detail, "cosine=0.800000")
        for source in (
            {**original, "binding": {**BINDING, "revision_sha256": "b" * 64}},
            {**original, "reference_sha256": "c" * 64},
            {**original, "reference_vector": [0, 0]},
            {**original, "reference_vector": [0, True]},
            {**original, "reference_vector": [5]},
            {**original, "reference_vector": [0, float("inf")]},
        ):
            with self.subTest(receipt=source), self.assertRaises(SemanticEvidenceError):
                execute_metric(
                    METRIC_ID, CAPTURE["output"], {**params, "receipt": source}
                )
        with self.assertRaisesRegex(SemanticEvidenceError, "embedding_text_mismatch"):
            execute_metric(METRIC_ID, CAPTURE["output"] + " ", params)
        opposite = {
            **original,
            "output_vector": [0, -1e308],
            "reference_vector": [0, 1e-308],
        }
        outcome = execute_metric(
            METRIC_ID, CAPTURE["output"], {**params, "receipt": opposite}
        )
        self.assertEqual((outcome.score, outcome.detail), (0.0, "cosine=-1.000000"))

    def test_sealed_matrix_replays_the_same_cosine_through_cli_and_worker(self):
        plan = {
            "schema": "open-evals-engine-plan-v1",
            "dataset": "semantic-fixture",
            "dataset_kind": "synthetic_seed",
            "eval_set": "semantic-similarity",
            "threshold": 85,
            "evaluators": [
                {
                    "name": "reference-cosine",
                    "metric_id": METRIC_ID,
                    "threshold": 85,
                    "params": {"binding": BINDING},
                }
            ],
            "rows": [
                {
                    "row_id": "transfer-01",
                    "input": "What is the current status?",
                    "output": CAPTURE["output"],
                    "expected": CAPTURE["reference"],
                    "metadata": {"embedding_receipt": receipt()},
                }
            ],
        }
        record = execute_plan(plan)
        self.assertEqual(record["results"][0]["value"], 80)
        self.assertEqual(record["decision"], "soft_fail")
        self.assertTrue(verify_record(record)["verified"])
        wrong = deepcopy(record)
        wrong["results"][0]["value"] = 100
        del wrong["fingerprint"]
        wrong["fingerprint"] = sha256(encode_artifact(wrong)).hexdigest()
        with self.assertRaisesRegex(ArtifactError, "record_replay_mismatch"):
            verify_record(wrong)
        command = [sys.executable, "-P", "-B", "-m", "open_evals_engine"]
        executed = subprocess.run(
            [*command, "run", "-"],
            input=encode_artifact(plan),
            capture_output=True,
            timeout=20,
        )
        self.assertEqual(executed.returncode, 3, executed.stderr)
        self.assertEqual(executed.stdout, encode_artifact(record) + b"\n")
        with make_server(
            "127.0.0.1", 0, create_app(TOKEN), handler_class=QuietHandler
        ) as server:
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                for route, body, expected in (
                    ("/v1/runs", plan, executed.stdout),
                    (
                        "/v1/runs/verify",
                        record,
                        encode_artifact(verify_record(record)) + b"\n",
                    ),
                ):
                    connection = HTTPConnection(
                        "127.0.0.1", server.server_port, timeout=20
                    )
                    try:
                        connection.request(
                            "POST",
                            route,
                            encode_artifact(body),
                            {
                                "Authorization": f"Bearer {TOKEN}",
                                "Content-Type": "application/json",
                            },
                        )
                        with connection.getresponse() as reply:
                            self.assertEqual(reply.status, 200)
                            self.assertEqual(reply.read(), expected)
                    finally:
                        connection.close()
            finally:
                server.shutdown()
                thread.join()
