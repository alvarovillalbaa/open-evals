import json
import os
import subprocess
import sys
import unittest
from dataclasses import replace
from hashlib import sha256
from pathlib import Path
from threading import Thread
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from wsgiref.simple_server import make_server

from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.batching import EvalStopPolicy
from open_evals_engine.contracts import (
    EvalDatasetContract,
    EvalRunRequest,
    EvalSetContract,
    MetricSpec,
)
from open_evals_engine.run_plan import (
    EvalDatasetRef,
    EvalRunPlan,
    decoded_plan_metadata,
    encode_plan_metadata,
)
from open_evals_engine.run_spec import (
    EvalRunSpecV1,
    build_eval_run_plan,
    preview_eval_run_spec,
)
from open_evals_engine.worker_api import create_app


def spec_payload(**overrides):
    return {
        "schema": "eval_run_spec",
        "schema_version": 1,
        "target_slug": "support",
        "workspace_member_id": "member-1",
        "target_type": "agent",
        "target_object_id": "agent-1",
        "target_key": "support/agent",
        "dataset_version_id": "dataset-v1",
        "repository_commit": "reviewed-commit",
        "configuration_checksum": "a" * 64,
        **overrides,
    }


def make_plan():
    dataset = EvalDatasetContract(
        name="reviewespañol",
        source_kind="production_snapshot",
        dataset_kind="golden",
        evaluator_names=("groundedness",),
        metadata={"fingerprint": "a" * 64},
    )
    eval_set = EvalSetContract(
        name="quality",
        target_slug="support",
        datasets=(
            dataset,
            EvalDatasetContract(name="holdout", dataset_kind="benchmark"),
        ),
        evaluators=(MetricSpec(name="groundedness", metric_id="llm_rubric"),),
        metadata={"criticality_thresholds": {"standard": 75, "critical": 95}},
    )
    request = EvalRunRequest(
        eval_set=eval_set,
        mode="calibration",
        include_golden_output=True,
        row_limit=2,
        metadata={
            "sampling_seed": "café",
            "enabled": True,
            "iteration": 2,
            "labels": ["á", "β"],
            "calibration_tolerance_pct": 2.5,
        },
    )
    plan = EvalRunPlan.from_request(
        request,
        target_kind="provided_output",
        mode=request.mode,
        external_url=None,
        wait_for_completion=True,
        stop_policy=EvalStopPolicy(max_tokens=2000),
    )
    return replace(plan, sampling=replace(plan.sampling, row_ids=("case-z", "case-a")))


class RunPlanTests(unittest.TestCase):
    def test_snapshot_replays_existing_authoring_fingerprint(self):
        plan = make_plan()
        snapshot = plan.to_dict()
        self.assertEqual(snapshot["fingerprint"], "a7cab43891886bd55dd98a8f")
        encoded = json.dumps(
            snapshot, ensure_ascii=False, separators=(",", ":"), sort_keys=True
        ).encode()
        self.assertEqual(
            sha256(encoded).hexdigest(),
            "5aeb4ac71e04cacde05e08430e733ba1bfea88d3bab7c67cb27938caa91835ab",
        )
        self.assertEqual(decoded_plan_metadata(snapshot), plan.metadata)
        self.assertEqual(snapshot["sampling"]["row_ids"], ["case-z", "case-a"])
        self.assertEqual(len(snapshot["datasets"]), 1)
        self.assertEqual(snapshot["stop_policy"]["max_tokens"], 2000)

    def test_duplicate_typed_metadata_cannot_replace_a_saved_value(self):
        entries = encode_plan_metadata(
            {"enabled": True, "iteration": 1, "route": ["A"]}
        )
        self.assertEqual(
            [entry["value_type"] for entry in entries],
            ["boolean", "integer", "string_list"],
        )
        with self.assertRaisesRegex(ValueError, "duplicate evaluation metadata"):
            decoded_plan_metadata({"metadata": [*entries, entries[0]]})

    def test_resolved_assets_preserve_the_authored_plan_contract(self):
        spec = EvalRunSpecV1.from_mapping(
            spec_payload(
                mode="calibration",
                target_kind="provided_output",
                row_ids="case-z, case-a",
                row_limit=2,
                sampling_seed="café",
                concurrency=2,
                wait_for_completion=True,
                include_golden_output=True,
                calibration_key="reference",
                calibration_version=1,
                stop_policy={"max_tokens": 2000},
                metadata={"labels": ["á", "β"], "calibration_tolerance_pct": 2.5},
            ),
            overrides={"concurrency": 4, "row_limit": None},
        )
        evaluator = MetricSpec(name="groundedness", metric_id="llm_rubric")
        catalog = EvalSetContract(
            name="quality", target_slug="support", evaluators=(evaluator,)
        )
        dataset = EvalDatasetRef(
            name="provided-dataset",
            dataset_kind="golden",
            source_kind="static",
            fingerprint="b" * 64,
            evaluator_names=(evaluator.name,),
        )
        snapshot = build_eval_run_plan(
            spec,
            eval_set=catalog,
            dataset=dataset,
            evaluator_names=(evaluator.name,),
            provider="fixture-provider",
            provider_version=7,
        ).to_dict()
        self.assertEqual(
            snapshot["execution"],
            {
                "adapter": "provided_output",
                "provider": "fixture-provider",
                "provider_version": 7,
                "target_execution_location": "provided_or_historical_output",
                "concurrency": 4,
                "wait_for_completion": True,
            },
        )
        self.assertEqual(snapshot["datasets"][0]["fingerprint"], "b" * 64)
        self.assertEqual(snapshot["sampling"]["row_ids"], ["case-z", "case-a"])
        self.assertEqual(snapshot["sampling"]["seed"], "café")
        self.assertEqual(snapshot["stop_policy"]["max_tokens"], 2000)
        self.assertTrue(snapshot["calibration"]["golden_output_check"])
        self.assertEqual(decoded_plan_metadata(snapshot)["labels"], ["á", "β"])

    def test_preview_rejects_invalid_authoring_controls(self):
        invalid = (
            ({"schema_version": 2}, "requires schema"),
            (
                {"target_kind": "invoke_external_target"},
                "requires an explicit external_url",
            ),
            ({"row_ids": ["row-1", "row-1"]}, "row_ids must be unique"),
            ({"row_limit": 2, "row_ids": ["row-1"]}, "row_limit must equal"),
            ({"concurrency": True}, "concurrency must be a positive integer"),
            ({"stop_policy": {"max_tokens": -1}}, "Invalid stop_policy"),
            (
                {"metadata": {"object": {"unresolved": 1}}},
                "not a supported typed value",
            ),
        )
        for fields, message in invalid:
            with self.subTest(fields=fields):
                with self.assertRaisesRegex(ArtifactError, message):
                    preview_eval_run_spec(spec_payload(**fields))

    def test_cli_and_authenticated_http_use_the_same_spec_preview(self):
        root = Path(__file__).resolve().parents[3]
        fixture = spec_payload(row_ids="case-z, case-a", sampling_seed="café")
        raw = encode_artifact(fixture)
        projected = preview_eval_run_spec(fixture)
        self.assertEqual(projected["spec"]["row_ids"], ["case-z", "case-a"])
        self.assertEqual(preview_eval_run_spec(projected["spec"]), projected)
        env = {
            **os.environ,
            "PYTHONPATH": str(root / "python/open_evals_engine/src"),
            "OPEN_EVALS_PYTHON": sys.executable,
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        cli = subprocess.run(
            [
                "node",
                str(root / "apps/cli/bin/open-evals.mjs"),
                "engine",
                "run-spec-validate",
                "-",
            ],
            input=raw,
            env=env,
            capture_output=True,
            timeout=10,
            check=True,
        )
        self.assertEqual(json.loads(cli.stdout), projected)
        token = "run-spec-local-fixture-token-only"
        with make_server("127.0.0.1", 0, create_app(token)) as server:
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                url = f"http://127.0.0.1:{server.server_port}/v1/run-specs/validate"
                headers = {
                    "Authorization": f"Bearer {token}",
                    "Content-Type": "application/json",
                }
                with urlopen(
                    Request(url, data=raw, headers=headers), timeout=8
                ) as reply:
                    self.assertEqual((reply.status, reply.read()), (200, cli.stdout))
                for body, auth, status in [
                    (raw, {}, 401),
                    (
                        raw.replace(b'"schema_version":1', b'"schema_version":2'),
                        headers,
                        422,
                    ),
                    (
                        raw.replace(
                            b'"schema_version":1',
                            b'"schema_version":1,"schema_version":1',
                        ),
                        headers,
                        422,
                    ),
                ]:
                    with self.assertRaises(HTTPError) as rejected:
                        urlopen(Request(url, data=body, headers=auth), timeout=8)
                    self.assertEqual(rejected.exception.code, status)
            finally:
                server.shutdown()
                thread.join(timeout=5)
