"""Replay a wheel-bound release through the local CLI and authenticated worker."""

import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from hashlib import sha256
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from wsgiref.simple_server import make_server

from open_evals_engine.artifacts import ArtifactError, encode_artifact, execute_plan
from open_evals_engine.comparison.release import (
    STAGED_SOURCE_PLAN_SCHEMA,
    STAGED_SOURCE_RECORD_SCHEMA,
    prepare_repository_release_sources,
)
from open_evals_engine.distribution import verify_installed_engine
from open_evals_engine.repository_behavior import PAIR_REQUEST_SCHEMA
from open_evals_engine.repository_staging import (
    EXECUTION_REQUEST_SCHEMA,
    GIT_ORDER_EXECUTION_REQUEST_SCHEMA,
    stage_repository_execution_request,
    verify_staged_repository_execution,
)
from open_evals_engine.worker_api import create_app
from test_artifacts import PACKAGE
from test_repository_behavior import repository_release_evidence


class StagedRepositoryReleaseTests(unittest.TestCase):
    def test_wheel_bound_release_replays_without_git(self):
        scratch = tempfile.TemporaryDirectory(prefix="open-evals-staged-release-")
        self.addCleanup(scratch.cleanup)
        root = Path(scratch.name)
        repo = root / "repo"
        repo.mkdir()
        worker = os.environ.get("OPEN_EVALS_STAGED_RELEASE_WORKER")
        pin_path = os.environ.get("OPEN_EVALS_STAGED_RELEASE_PIN")
        self.assertEqual(bool(worker), bool(pin_path))
        working = Path(worker) if worker else PACKAGE.parents[1]
        env = {
            **os.environ,
            "OPEN_EVALS_PYTHON": sys.executable,
            "PYTHONDONTWRITEBYTECODE": "1",
            "PYTHONPATH": "" if worker else str(PACKAGE / "src"),
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_DATE": "2026-11-27T10:00:00Z",
            "GIT_COMMITTER_DATE": "2026-11-27T10:00:00Z",
        }

        def git(*args):
            return subprocess.check_output(
                ["git", "-C", repo, *args], env=env, text=True, timeout=10
            ).strip()

        def cli(operation, value, *opts, status=0):
            result = subprocess.run(
                [
                    "node",
                    "apps/cli/bin/open-evals.mjs",
                    "engine",
                    operation,
                    "-",
                    *opts,
                ],
                cwd=working,
                env=env,
                input=encode_artifact(value),
                capture_output=True,
                timeout=15,
            )
            self.assertEqual(result.returncode, status, result.stderr)
            return result.stdout

        if pin_path:
            self.assertFalse((working / "python/open_evals_engine/src").exists())
            pin_bytes = Path(pin_path).read_bytes()
            pin = json.loads(pin_bytes)
            attested = verify_installed_engine(pin, require_wheel_receipt=True)
            self.assertTrue(Path(attested["origin"]).is_relative_to(sys.prefix))
        else:
            pin = {"source_sha256": "1" * 64, "wheel_sha256": "2" * 64}
            pin_bytes = encode_artifact(pin)
            patch_attest = patch(
                "open_evals_engine.distribution.verify_installed_engine",
                return_value={"source_sha256": pin["source_sha256"]},
            )
            attest = patch_attest.start()
            self.addCleanup(patch_attest.stop)

        git("init", "-q")
        git("config", "user.name", "Open Evals Fixture")
        git("config", "user.email", "fixture@open-evals.invalid")
        git("config", "core.hooksPath", os.devnull)
        # 'rules.txt' sorts before 'rules/reference.txt' in Git, unlike Path order.
        (repo / "instrument/rules").mkdir(parents=True)
        (repo / "src").mkdir()
        (repo / "engine-pin.json").write_bytes(pin_bytes)
        (repo / "instrument/rules.txt").write_text("Exact match")
        reference = repo / "instrument/rules/reference.txt"
        response = repo / "src/response.txt"
        reference.write_text("Waiting")
        response.write_text("Pending")
        git("add", ".")
        git("commit", "-qm", "Reserve baseline")
        baseline = git("rev-parse", "HEAD")
        reference.write_text("Confirmed")
        response.write_text("Confirmed")
        git("add", ".")
        git("commit", "-qm", "Reserve candidate and instrument")
        pair = json.loads(
            cli(
                "behavior-pair-plan",
                {
                    "schema": PAIR_REQUEST_SCHEMA,
                    "target": "response",
                    "candidate_ref": git("rev-parse", "HEAD"),
                    "upstream_ref": baseline,
                    "behavior_sources": ["src"],
                    "instrument_sources": ["instrument"],
                },
                "--repo-root",
                repo,
            )
        )
        release = {
            "pair": pair,
            "expected_pair_fingerprint": pair["fingerprint"],
            "absolute_threshold": 100,
            "maximum_regression": 0,
            "staged_execution": {"engine_pin_sha256": sha256(pin_bytes).hexdigest()},
        }

        def stage(side, schema):
            request = {
                "schema": schema,
                "scope": {
                    "target": pair["target"],
                    "behavior_sources": pair["behavior_sources"],
                    "instrument_sources": pair["instrument_sources"],
                    "receipt_path": ".execution.json",
                    "engine_pin_path": "engine-pin.json",
                    "require_wheel_receipt": True,
                },
                "pins": {
                    "evaluation_execution_id": side,
                    "behavior_commit": pair[side]["commit"],
                    "behavior_checksum": pair[side]["behavior_checksum"],
                    "instrument_commit": pair["candidate"]["commit"],
                },
            }
            destination = root / f"{side}-{schema}"
            receipt = (
                json.loads(
                    cli(
                        "behavior-execution-stage",
                        request,
                        "--repo-root",
                        repo,
                        "--destination",
                        destination,
                    )
                )
                if worker
                else stage_repository_execution_request(
                    request, repo_root=repo, destination=destination
                )
            )
            self.assertEqual(
                receipt["execution"]["engine_wheel_sha256"], pin["wheel_sha256"]
            )
            return destination, {
                "request": request,
                "receipt": receipt,
                "expected_fingerprint": receipt["fingerprint"],
            }

        arms = {
            side: stage(side, GIT_ORDER_EXECUTION_REQUEST_SCHEMA)
            for side in ("baseline", "candidate")
        }
        _, legacy = stage("candidate", EXECUTION_REQUEST_SCHEMA)
        repo.rename(root / "retained-git")
        sources = {}
        for side, (destination, proof) in arms.items():
            self.assertFalse((destination / ".git").exists())
            replay = (
                json.loads(
                    cli(
                        "behavior-execution-verify", proof, "--destination", destination
                    )
                )
                if worker
                else verify_staged_repository_execution(proof, destination=destination)
            )
            self.assertEqual(replay, proof["receipt"])
            plan = {
                "schema": "open-evals-engine-plan-v1",
                "dataset": "release-fixture",
                "dataset_kind": "synthetic_seed",
                "eval_set": "response",
                "threshold": 100,
                "evaluators": [
                    {"name": "match", "metric_id": "text_equals", "threshold": 100}
                ],
                "rows": [
                    {
                        "row_id": "response",
                        "input": "Status",
                        "expected": (
                            destination / reference.relative_to(repo)
                        ).read_text(),
                        "output": (
                            destination / response.relative_to(repo)
                        ).read_text(),
                    }
                ],
            }
            result = (
                json.loads(cli("run", plan, status=3 if side == "baseline" else 0))
                if worker
                else execute_plan(plan)
            )
            self.assertEqual(
                result["decision"], "soft_fail" if side == "baseline" else "pass"
            )
            sources[side] = result
            release[side] = {
                "kind": "engine",
                "run_id": side,
                "behavior_checksum": pair[side]["behavior_checksum"],
                "result_fingerprint": result["fingerprint"],
            }
            release["staged_execution"][side] = proof
        if not worker:
            attest.assert_called_with(pin, require_wheel_receipt=True)

        stage_evidence = release["staged_execution"]
        controls = (
            ({"candidate": legacy}, "repository_release_instrument_mismatch"),
            (
                {"candidate": stage_evidence["baseline"]},
                "repository_release_staged_execution_mismatch",
            ),
            ({"engine_pin_sha256": "0" * 64}, "repository_release_instrument_mismatch"),
            (
                {
                    "candidate": {
                        **stage_evidence["candidate"],
                        "expected_fingerprint": "0" * 64,
                    }
                },
                "repository_execution_receipt_pin_mismatch",
            ),
        )
        for change, diagnostic in controls:
            with (
                self.subTest(diagnostic=diagnostic),
                self.assertRaisesRegex(ArtifactError, diagnostic),
            ):
                prepare_repository_release_sources(
                    {**release, "staged_execution": {**stage_evidence, **change}}
                )

        prepared = json.loads(cli("release-repository-source-plan", release))
        self.assertEqual(prepared["plan"]["schema"], STAGED_SOURCE_PLAN_SCHEMA)
        self.assertNotEqual(
            prepared["plan"]["instrument_checksum"], pair["instrument_checksum"]
        )
        self.assertEqual(
            prepared["plan"]["instrument_checksum"],
            stage_evidence["candidate"]["receipt"]["execution"]["instrument_checksum"],
        )
        comparison = {"plan": prepared["plan"], "sources": sources}
        record = json.loads(cli("release-source-compare", comparison))
        self.assertEqual(
            (record["schema"], record["decision"]),
            (STAGED_SOURCE_RECORD_SCHEMA, "pass"),
        )
        verification = {
            "record": record,
            "sources": sources,
            "expected_plan_fingerprint": prepared["plan_fingerprint"],
        }
        evidence = repository_release_evidence(pair["target"], verification)
        operations = (
            ("release-repository-source-plan", "sources/repository-plan", release),
            ("release-source-compare", "sources/compare", comparison),
            ("release-source-verify", "sources/verify", verification),
            ("release-evidence-check", "evidence/check", evidence),
        )
        token = "fixture-local-wheel-bound-release-token"
        with make_server("127.0.0.1", 0, create_app(token)) as server:
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:

                def post(path, value, authorize=True):
                    route = f"http://127.0.0.1:{server.server_port}/v1/release/{path}"
                    headers = {"Content-Type": "application/json"}
                    if authorize:
                        headers["Authorization"] = f"Bearer {token}"
                    return urlopen(
                        Request(route, data=encode_artifact(value), headers=headers),
                        timeout=8,
                    )

                for operation, path, value in operations:
                    with post(path, value) as reply:
                        self.assertEqual(
                            (reply.status, reply.read()), (200, cli(operation, value))
                        )
                with self.assertRaises(HTTPError) as rejected:
                    post("sources/repository-plan", release, authorize=False)
                self.assertEqual(rejected.exception.code, 401)
                with self.assertRaises(HTTPError) as rejected:
                    post(
                        "sources/verify",
                        {**verification, "expected_plan_fingerprint": "0" * 64},
                    )
                self.assertEqual(rejected.exception.code, 422)
                self.assertIn(b"engine_artifact_invalid", rejected.exception.read())
            finally:
                server.shutdown()
                thread.join(timeout=8)
        if proof_path := os.environ.get("OPEN_EVALS_STAGED_RELEASE_PROOF"):
            Path(proof_path).write_bytes(encode_artifact(verification) + b"\n")
