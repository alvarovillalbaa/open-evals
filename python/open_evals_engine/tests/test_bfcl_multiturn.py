"""Check capture binding and the published BFCL multi-turn scoring rules."""

from __future__ import annotations

import json
import subprocess
import sys
import threading
import unittest
from copy import deepcopy
from hashlib import sha256
from urllib.request import Request, urlopen
from wsgiref.simple_server import make_server

from open_evals_engine.artifacts import (
    ArtifactError,
    encode_artifact,
    execute_plan,
    verify_record,
)
from open_evals_engine.bfcl_multiturn import (
    bfcl_multiturn_matrix,
    prepare_bfcl_multiturn,
)
from open_evals_engine.evaluators.bfcl_multiturn import bfcl_multi_turn_replay
from open_evals_engine.worker_api import create_app
from test_bfcl import QuietHandler, _file

_ENV = "d" * 64
_CATEGORY = "multi_turn_miss_func"


def _sha(text):
    return sha256(text.encode()).hexdigest()


def _question_inputs():
    ids = [f"{_CATEGORY}_0", f"{_CATEGORY}_9"]
    questions = [
        {
            "id": row_id,
            "question": [
                [{"role": "user", "content": "What is in room 5?"}],
                [],
                [{"role": "user", "content": "Move the reservation."}],
            ],
            "initial_config": {
                "RoomQueue": {"queue": [], "next_id": 9_007_199_254_740_995}
            },
            "path": ["RoomQueue.find", "RoomQueue.move"],
            "involved_classes": ["RoomQueue"],
            "missed_function": {"1": ["move"]},
            "excluded_function": ["cancel"],
        }
        for row_id in ids
    ]
    answers = [
        {"id": row_id, "ground_truth": [["find(5)", "lookup(5)"], [], ["move(5)"]]}
        for row_id in reversed(ids)
    ]
    return {
        "schema": "open-evals-bfcl-multi-turn-prepare-v1",
        "category": _CATEGORY,
        "case_ids": ids,
        "questions": _file(questions),
        "answers": _file(answers),
    }


def _turn(steps, state):
    return {
        "steps": [[_sha(result) for result in group] for group in steps],
        "state": {} if state is None else {"RoomQueue": {"rooms": _sha(state)}},
    }


def _trace(*turns):
    return {"schema": "open-evals-bfcl-multi-turn-trace-v1", "turns": list(turns)}


def _archive(source, role, traces):
    body = {
        "schema": "open-evals-bfcl-multi-turn-captures-v1",
        "role": role,
        "source_fingerprint": source["fingerprint"],
        "environment_fingerprint": _ENV,
        "rows": [
            {"row_id": row["row_id"], "trace": trace}
            for row, trace in zip(source["rows"], traces, strict=True)
        ][::-1],
    }
    raw = encode_artifact(body).decode() + "\n"
    return {"text": raw, "sha256": _sha(raw)}


def _binding(source):
    reference = _trace(
        _turn([["lookup", "found"]], "initial"),
        _turn([], None),
        _turn([["moved"]], "final"),
    )
    observed = _trace(
        _turn([["found"], ["lookup"], ["moved"]], "initial"),
        _turn([["incidental"]], "unscored"),
        _turn([["cleanup"]], "final"),
    )
    return {
        "source": source,
        "expected_fingerprint": source["fingerprint"],
        "expected_environment_fingerprint": _ENV,
        "reference_capture": _archive(source, "reference", [reference, reference]),
        "observed_capture": _archive(source, "observed", [observed, _trace()]),
        "dataset": "bfcl-v4",
        "eval_set": "multi-turn",
        "threshold": 50,
    }


class BfclMultiturnTests(unittest.TestCase):
    def test_cumulative_multiset_state_and_no_call_turn_semantics(self):
        expected = _trace(
            _turn([["repeat", "repeat"]], "before"),
            _turn([], None),
            _turn([["repeat", "repeat", "ready"]], "after"),
        )
        first = _turn([["repeat"], ["repeat"]], "before")
        skipped = _turn([["ready"]], "ignored state")
        last = _turn([["other"]], "after")
        last["state"]["RoomQueue"]["uncompared_public_member"] = _sha("extra")
        passing = _trace(first, skipped, last)
        self.assertTrue(bfcl_multi_turn_replay(passing, reference=expected).passed)
        for turn_index, changed, suffix in (
            (0, _turn([["repeat", "different"]], "before"), "response_mismatch:0"),
            (2, _turn([["other"]], "bad"), "state_mismatch:2"),
            (2, _turn([[]], "after"), "missing_calls:2"),
            (2, {"steps": [[_sha("other")]], "state": {}}, "state_mismatch:2"),
        ):
            with self.subTest(suffix=suffix):
                trace = deepcopy(passing)
                trace["turns"][turn_index] = changed
                outcome = bfcl_multi_turn_replay(trace, reference=expected)
                self.assertFalse(outcome.passed)
                self.assertEqual(outcome.detail, "bfcl_multi_turn_" + suffix)

    def test_binds_exact_captures_and_the_run_replays(self):
        src = prepare_bfcl_multiturn(_question_inputs())
        simulator_case = json.loads(src["rows"][0]["question_json"])
        self.assertEqual(
            simulator_case["initial_config"]["RoomQueue"]["next_id"],
            9_007_199_254_740_995,
        )
        request = _binding(src)
        plan = bfcl_multiturn_matrix(request)
        self.assertEqual(
            [row["row_id"] for row in plan["rows"]],
            [row["row_id"] for row in src["rows"]],
        )
        self.assertNotIn(b"initial_config", encode_artifact(plan))
        self.assertNotIn(b"reference_calls", encode_artifact(plan))
        self.assertNotIn(b"incidental", encode_artifact(plan))
        run = execute_plan(plan)
        self.assertEqual([item["passed"] for item in run["results"]], [True, False])
        self.assertEqual(
            run["results"][1]["annotation"], "bfcl_multi_turn_turn_coverage"
        )
        self.assertTrue(verify_record(run)["verified"])
        self.assertEqual(
            plan["rows"][0]["metadata"]["bfcl_environment_fingerprint"], _ENV
        )

    def test_rejects_changed_archive_misbound_rows_and_wrong_reference_counts(self):
        src = prepare_bfcl_multiturn(_question_inputs())
        request = _binding(src)
        original = request["reference_capture"]
        with self.assertRaisesRegex(ArtifactError, "capture_pin_mismatch"):
            bfcl_multiturn_matrix(
                {
                    **request,
                    "reference_capture": {**original, "text": original["text"] + " "},
                }
            )
        for edit, error in (
            (
                lambda data: data.update(environment_fingerprint="9" * 64),
                "capture_contract_mismatch",
            ),
            (
                lambda data: data["rows"].__setitem__(1, data["rows"][0]),
                "capture_coverage_mismatch",
            ),
            (
                lambda data: data["rows"][0]["trace"]["turns"][0]["steps"][0].pop(),
                "reference_capture_execution_mismatch",
            ),
            (
                lambda data: data["rows"][0]["trace"]["turns"][0].update(state={}),
                "reference_capture_execution_mismatch",
            ),
        ):
            with self.subTest(error=error):
                edited = json.loads(original["text"])
                edit(edited)
                text = json.dumps(edited)
                with self.assertRaisesRegex(ArtifactError, error):
                    bfcl_multiturn_matrix(
                        {
                            **request,
                            "reference_capture": {"text": text, "sha256": _sha(text)},
                        }
                    )

    def test_cli_and_worker_prepare_bind_score_and_replay(self):
        token = "open-evals-bfcl-multi-turn-fixture-token"
        with make_server(
            "127.0.0.1", 0, create_app(token), handler_class=QuietHandler
        ) as service:
            worker = threading.Thread(target=service.serve_forever)
            worker.start()
            try:

                def agree(command, route, artifact):
                    raw = encode_artifact(artifact)
                    local = subprocess.run(
                        [sys.executable, "-B", "-m", "open_evals_engine", command, "-"],
                        input=raw,
                        capture_output=True,
                        timeout=15,
                        check=True,
                    )
                    request = Request(
                        f"http://127.0.0.1:{service.server_port}{route}",
                        data=raw,
                        headers={
                            "Content-Type": "application/json",
                            "Authorization": f"Bearer {token}",
                        },
                    )
                    with urlopen(request, timeout=15) as response:
                        self.assertEqual(local.stdout, response.read())
                    return json.loads(local.stdout)

                path = "/v1/imports/bfcl/multi-turn"
                source = agree("bfcl-multiturn-prepare", path, _question_inputs())
                matrix = agree(
                    "bfcl-multiturn-matrix", path + "/matrix", _binding(source)
                )
                self.assertEqual(matrix["threshold"], 50)
                success = deepcopy(matrix)
                success["rows"] = [matrix["rows"][0]]
                run = agree("run", "/v1/runs", success)
                self.assertTrue(agree("verify", "/v1/runs/verify", run)["verified"])
            finally:
                service.shutdown()
                worker.join()
