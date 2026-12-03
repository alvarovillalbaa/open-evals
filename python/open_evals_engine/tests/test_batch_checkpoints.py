"""A retained matrix checkpoint resumes through the native batch evaluator."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import unittest
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from unittest.mock import patch
from urllib.request import Request, urlopen
from wsgiref.simple_server import WSGIRequestHandler, make_server

from open_evals_engine.artifacts import (
    BATCHED_PLAN_SCHEMA,
    ArtifactError,
    _fingerprint,
    encode_artifact,
    execute_plan,
    report_record,
    verify_record,
)
from open_evals_engine.batch_checkpoints import (
    cancel_matrix_batches,
    plan_matrix_batches,
    step_matrix_batches,
)
from open_evals_engine.comparison.release import PROJECTION_SCHEMA, project_release_run
from open_evals_engine.matrix import evaluate_core_metrics
from open_evals_engine.worker_api import create_app

PACKAGE = Path(__file__).resolve().parents[1]
CLI = PACKAGE.parent.parent / "apps" / "cli" / "bin" / "open-evals.mjs"
TOKEN = "matrix-checkpoint-local-fixture-token"


def fixture(*, stop=False):
    return {
        "schema": BATCHED_PLAN_SCHEMA,
        "dataset": "checkpoint-fixtures",
        "dataset_kind": "synthetic_seed",
        "eval_set": "lookup-trajectory",
        "threshold": 80,
        "stop_policy": {"batch_size": 2, "warmup_rows": 2},
        "evaluators": [
            {
                "name": "lookup-used",
                "metric_id": "trajectory_tool_used",
                "threshold": 100,
                "params": {"trace": "$trace", "tool": "lookup"},
            }
        ],
        "rows": [
            {
                "row_id": f"row-{index}",
                "input": f"input {index}",
                "output": f"result {index}",
                "trace": [{"name": "lookup" if not stop or index == 1 else "other"}],
            }
            for index in range(1, 6)
        ],
    }


def step_request(plan, checkpoint=None, *, limit=1):
    return {
        "plan": plan,
        "expected_plan_fingerprint": plan_matrix_batches(plan)["plan_fingerprint"],
        "max_batches": limit,
        "resume": {
            "checkpoint": checkpoint,
            "expected_fingerprint": checkpoint["fingerprint"],
        }
        if checkpoint is not None
        else None,
    }


def rehash(checkpoint):
    body = {key: value for key, value in checkpoint.items() if key != "fingerprint"}
    return {**body, "fingerprint": _fingerprint(body)}


class BatchCheckpointTests(unittest.TestCase):
    def test_continuation_never_reevaluates_earlier_batches(self):
        plan = fixture()
        full = execute_plan(plan)
        with patch(
            "open_evals_engine.artifacts.evaluate_core_metrics",
            wraps=evaluate_core_metrics,
        ) as grading:
            first = step_matrix_batches(step_request(plan))
            self.assertEqual(first["status"], "pending")
            self.assertEqual(first["checkpoint"]["batch_progress"]["observed_rows"], 2)
            second = step_matrix_batches(step_request(plan, first["checkpoint"]))
            self.assertEqual(second["status"], "pending")
            self.assertEqual(second["checkpoint"]["batch_progress"]["observed_rows"], 4)
            third = step_matrix_batches(step_request(plan, second["checkpoint"]))
            self.assertEqual(third["status"], "completed")
            self.assertEqual(
                [
                    [case.row_id for case in call.kwargs["pairs"]]
                    for call in grading.call_args_list
                ],
                [["row-1", "row-2"], ["row-3", "row-4"], ["row-5"]],
            )
        self.assertEqual(encode_artifact(third["record"]), encode_artifact(full))
        self.assertTrue(verify_record(third["record"])["verified"])

    def test_stopping_policy_is_preserved_across_the_checkpoint(self):
        plan = fixture(stop=True)
        first = step_matrix_batches(step_request(plan))
        second = step_matrix_batches(step_request(plan, first["checkpoint"], limit=128))
        self.assertEqual(second["status"], "stopped")
        self.assertEqual(
            second["record"]["batch_progress"]["stop_reason"]["type"],
            "dataset_pass_impossible",
        )
        self.assertEqual(second["record"]["unexecuted_row_ids"], ["row-5"])
        self.assertEqual(second["record"], execute_plan(plan))
        zero = {**plan, "stop_policy": {**plan["stop_policy"], "max_tokens": 0}}
        with patch(
            "open_evals_engine.artifacts.evaluate_core_metrics",
            wraps=evaluate_core_metrics,
        ) as grading:
            terminal = step_matrix_batches(step_request(zero))
            grading.assert_not_called()
        self.assertEqual(terminal["status"], "stopped")
        self.assertEqual(
            terminal["record"]["batch_progress"]["stop_reason"], {"type": "zero_budget"}
        )

    def test_invalid_measurements_progress_and_independent_pins_stop_before_grading(
        self,
    ):
        plan = fixture()
        checkpoint = step_matrix_batches(step_request(plan))["checkpoint"]
        renamed = deepcopy(checkpoint)
        renamed["batches"][0][0]["row_id"] = "row-4"
        incorrect_progress = deepcopy(checkpoint)
        incorrect_progress["batch_progress"]["observed_rows"] = 4
        incompatible = deepcopy(checkpoint)
        incompatible["implementations"][0]["version"] += 1
        stale_pin = step_request(plan, checkpoint)
        stale_pin["resume"]["expected_fingerprint"] = "0" * 64
        bad_plan_pin = step_request(plan, checkpoint)
        bad_plan_pin["expected_plan_fingerprint"] = "0" * 64
        with patch(
            "open_evals_engine.artifacts.evaluate_core_metrics",
            wraps=evaluate_core_metrics,
        ) as grading:
            for request, code in (
                (stale_pin, "matrix_checkpoint_pin_mismatch"),
                (bad_plan_pin, "matrix_checkpoint_plan_pin_mismatch"),
                (
                    step_request(plan, rehash(renamed)),
                    "matrix_checkpoint_measurement_identity_mismatch",
                ),
                (
                    step_request(plan, rehash(incorrect_progress)),
                    "matrix_checkpoint_progress_mismatch",
                ),
                (
                    step_request(plan, rehash(incompatible)),
                    "matrix_checkpoint_instrument_mismatch",
                ),
            ):
                with (
                    self.subTest(code=code),
                    self.assertRaisesRegex(ArtifactError, code),
                ):
                    step_matrix_batches(request)
            grading.assert_not_called()

    def test_verify_independently_replays_the_restored_measurements(self):
        plan = fixture()
        checkpoint = step_matrix_batches(step_request(plan))["checkpoint"]
        checkpoint["batches"][0][0]["annotation"] = "different retained measurement"
        # A new pin authorizes these bytes for continuation. Full verification
        # still requires every measurement to match fresh deterministic replay.
        result = step_matrix_batches(step_request(plan, rehash(checkpoint), limit=128))
        self.assertEqual(result["status"], "completed")
        with self.assertRaisesRegex(ArtifactError, "record_replay_mismatch"):
            verify_record(result["record"])

    def test_cancellation_seals_the_pinned_prefix_without_grading_new_rows(self):
        plan = fixture()
        checkpoint = step_matrix_batches(step_request(plan))["checkpoint"]
        request = step_request(plan, checkpoint)
        del request["max_batches"]
        with patch("open_evals_engine.artifacts.evaluate_core_metrics") as grading:
            response = cancel_matrix_batches(request)
            with self.assertRaisesRegex(
                ArtifactError, "matrix_checkpoint_pin_mismatch"
            ):
                cancel_matrix_batches(
                    {
                        **request,
                        "resume": {
                            **request["resume"],
                            "expected_fingerprint": "0" * 64,
                        },
                    }
                )
            with self.assertRaisesRegex(
                ArtifactError, "matrix_cancellation_requires_checkpoint"
            ):
                cancel_matrix_batches({**request, "resume": None})
            grading.assert_not_called()
        self.assertEqual(response["status"], "cancelled")
        record = response["record"]
        self.assertEqual(record["decision"], "hard_fail")
        self.assertEqual(record["executed_row_ids"], ["row-1", "row-2"])
        self.assertEqual(record["unexecuted_row_ids"], ["row-3", "row-4", "row-5"])
        self.assertEqual(record["results"], checkpoint["batches"][0])
        markdown = report_record(record)["markdown"]
        self.assertIn("- Status: `cancelled`", markdown)
        self.assertIn("- Executed rows: `2`", markdown)
        self.assertIn("- Recommended action: `review`", markdown)
        self.assertEqual(
            record["batch_progress"]["stop_reason"],
            {
                "type": "cancelled",
                "checkpoint_fingerprint": checkpoint["fingerprint"],
            },
        )
        with patch(
            "open_evals_engine.artifacts.evaluate_core_metrics",
            wraps=evaluate_core_metrics,
        ) as grading:
            self.assertTrue(verify_record(record)["verified"])
            self.assertEqual(grading.call_count, 1)
            self.assertEqual(
                [case.row_id for case in grading.call_args.kwargs["pairs"]],
                ["row-1", "row-2"],
            )
        changed = deepcopy(record)
        changed["batch_progress"]["stop_reason"]["checkpoint_fingerprint"] = "0" * 64
        with self.assertRaisesRegex(
            ArtifactError, "matrix_cancellation_checkpoint_mismatch"
        ):
            verify_record(rehash(changed))
        with self.assertRaisesRegex(ArtifactError, "release_run_stopped_by_policy"):
            project_release_run(
                {
                    "schema": PROJECTION_SCHEMA,
                    "target": "lookup",
                    "record": record,
                    "origin": {
                        "run_id": "cancelled-run",
                        "behavior_checksum": "0" * 64,
                        "instrument_commit": "fixture-instrument",
                        "instrument_checksum": "1" * 64,
                    },
                }
            )

    def test_saved_cli_checkpoint_can_finish_on_an_authenticated_worker(self):
        root = str(PACKAGE / "src")
        environment = {
            "PATH": os.environ["PATH"],
            "PYTHONPATH": root,
            "OPEN_EVALS_PYTHON": sys.executable,
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        with patch.dict(os.environ, {"PYTHONPATH": root}):
            app = create_app(TOKEN)

        class Handler(WSGIRequestHandler):
            def log_message(self, *_args):
                pass

        def cli(command, value, *, out=None, status=0):
            result = subprocess.run(
                [
                    "node",
                    str(CLI),
                    "engine",
                    command,
                    "-",
                    *(["--out", str(out)] if out else []),
                ],
                input=encode_artifact(value),
                capture_output=True,
                env=environment,
                timeout=10,
                check=False,
            )
            self.assertEqual(result.returncode, status, result.stderr)
            return out.read_bytes() if out else result.stdout

        plan = fixture(stop=True)
        with TemporaryDirectory() as directory:
            pin = json.loads(cli("matrix-batch-plan", plan))
            self.assertEqual(pin, plan_matrix_batches(plan))
            first = cli(
                "matrix-batch-step",
                step_request(plan),
                out=Path(directory) / "checkpoint.json",
            )
            checkpoint = json.loads(first)["checkpoint"]
            resume = step_request(plan, checkpoint)
            expected = cli("matrix-batch-step", resume, status=3)
            with make_server("127.0.0.1", 0, app, handler_class=Handler) as server:
                thread = Thread(target=server.serve_forever)
                thread.start()
                try:
                    req = Request(
                        f"http://127.0.0.1:{server.server_port}/v1/matrix/batches/step",
                        data=encode_artifact(resume),
                        headers={
                            "Content-Type": "application/json",
                            "Authorization": f"Bearer {TOKEN}",
                        },
                    )
                    with urlopen(req, timeout=8) as response:
                        self.assertEqual(response.status, 200)
                        self.assertEqual(response.read(), expected)
                    verified = cli("verify", json.loads(expected)["record"])
                    self.assertTrue(json.loads(verified)["verified"])
                    del resume["max_batches"]
                    cancelled = cli("matrix-batch-cancel", resume, status=3)
                    cancel = Request(
                        f"http://127.0.0.1:{server.server_port}/v1/matrix/batches/cancel",
                        data=encode_artifact(resume),
                        headers=req.headers,
                    )
                    with urlopen(cancel, timeout=8) as response:
                        self.assertEqual(response.read(), cancelled)
                    checked = cli("verify", json.loads(cancelled)["record"])
                    self.assertTrue(json.loads(checked)["verified"])
                finally:
                    server.shutdown()
                    thread.join()


if __name__ == "__main__":
    unittest.main()
