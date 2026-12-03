"""Replay a synthetic input draft and prepare it as an unreviewed dataset."""

from __future__ import annotations

import io
import json
import os
import subprocess
import sys
import unittest
from copy import deepcopy
from hashlib import sha256
from pathlib import Path
from unittest.mock import patch

from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.dataset_preparation import prepare_dataset
from open_evals_engine.synthetic_inputs import (
    REQUEST_SCHEMA,
    materialize_synthetic_inputs,
    plan_synthetic_inputs,
)
from open_evals_engine.worker_api import create_app
from test_dataset_preparation import workbook_fixture

PACKAGE = Path(__file__).resolve().parents[1]
CLI = PACKAGE.parent.parent / "apps" / "cli" / "bin" / "open-evals.mjs"
TOKEN = "synthetic-dataset-fixture-token-only"
REQUEST = {
    "schema": REQUEST_SCHEMA,
    "target_slug": "support/chat",
    "count": 2,
    "scenarios": [{"language": "es", "topic": "account"}],
    "persona": "support customer",
    "red_team": True,
    "multi_turn": True,
    "seed": "fixture",
}
RESPONSE = """{"items":[
{"case_id":"conversation","turns":[{"input":"¿Ya está?","response":"Sí"},{"input":"¿Cuándo?"}]},
{"case_id":"boolean","input":false}
]}"""


def scenario_csv(text='code;description\nA;"Escalación\nseguimiento"\n'):
    return {
        "format": "csv",
        "text": text,
        "delimiter": ";",
        "sha256": sha256(text.encode()).hexdigest(),
    }


def scenario_xlsx():
    source = workbook_fixture()["source"]
    del source["json_columns"]
    return source


def materialization_request(text=RESPONSE, **options):
    plan = plan_synthetic_inputs({**REQUEST, **options})
    return {
        "plan": plan,
        "expected_plan_fingerprint": plan["fingerprint"],
        "response": {"text": text, "sha256": sha256(text.encode()).hexdigest()},
    }


class SyntheticInputsTests(unittest.TestCase):
    def test_drafts_feed_dataset_preparation_with_stable_ids_and_no_references(self):
        request = materialization_request()
        plan = request["plan"]
        reordered = plan_synthetic_inputs(
            {
                **REQUEST,
                "scenarios": [{"topic": "account", "language": "es"}],
            }
        )
        self.assertEqual(reordered, plan)
        self.assertIn(
            "Generate 2 realistic eval inputs for the AI target", plan["prompt"]
        )
        record = materialize_synthetic_inputs(request)
        self.assertEqual(record, materialize_synthetic_inputs(request))
        prepared = prepare_dataset(
            {
                "schema": "open-evals-dataset-preparation-request-v1",
                "dataset": {"name": "support", "kind": record["dataset_kind"]},
                "source": record["source"],
                "target_scope": None,
                "include_golden_output": False,
            }
        )
        rows = prepared["rows"]
        self.assertEqual([row["row_id"] for row in rows], ["conversation", "boolean"])
        self.assertEqual(rows[0]["history"], [{"input": "¿Ya está?", "response": "Sí"}])
        self.assertIs(rows[1]["input"], False)
        self.assertTrue(
            all(row["expected"] is None and row["output"] is None for row in rows)
        )
        self.assertEqual(rows[0]["metadata"]["source_kind"], "red_team")

    def test_pinned_scenario_sources_append_in_order_and_replay_without_provider(self):
        expected = [
            (scenario_csv(), {"code": "A", "description": "Escalación\nseguimiento"}),
            (
                scenario_xlsx(),
                {
                    "ID": "001",
                    "Input": '{"query":"café"}',
                    "Output": False,
                    "Expected Output": False,
                    "Metadata": "{}",
                    "Context": "line\rnext _x000D_",
                },
            ),
        ]
        for source, first_row in expected:
            with self.subTest(source=source["format"]):
                request = materialization_request(scenario_source=source)
                plan = request["plan"]
                scenarios = json.loads(plan["prompt"].split("\nScenarios:\n", 1)[1])
                self.assertEqual(scenarios[:2], [*REQUEST["scenarios"], first_row])
                self.assertEqual(plan["request"]["scenario_source"], source)
                self.assertEqual(materialize_synthetic_inputs(request)["row_count"], 2)
                plan["request"]["scenario_source"]["sha256"] = "0" * 64
                with self.assertRaisesRegex(
                    ArtifactError, "dataset_source_pin_mismatch"
                ):
                    materialize_synthetic_inputs(request)

    def test_scenario_csv_refuses_ambiguous_rows_and_overflow(self):
        for source, inline, error in (
            (scenario_csv("case;case\na;b"), [], "invalid_scenario_table_header"),
            (scenario_csv("case;value\na;b;c"), [], "invalid_scenario_table_row"),
            (scenario_csv("case;value\na"), [], "invalid_scenario_table_row"),
            (scenario_csv("case\n"), [], "synthetic_scenario_count_outside_limits"),
            (
                scenario_csv(),
                [{"case": "inline"}] * 128,
                "synthetic_scenario_count_outside_limits",
            ),
        ):
            with (
                self.subTest(error=error),
                self.assertRaisesRegex(ArtifactError, error),
            ):
                plan_synthetic_inputs(
                    {**REQUEST, "scenarios": inline, "scenario_source": source}
                )

    def test_bad_pins_and_invalid_model_rows_are_rejected(self):
        request = materialization_request()
        for options, error in (
            ({"expected_plan_fingerprint": "0" * 64}, "synthetic_plan_pin_mismatch"),
            (
                {"plan": {**request["plan"], "prompt": "stale"}},
                "synthetic_plan_pin_mismatch",
            ),
            (
                {"response": {**request["response"], "text": "different"}},
                "synthetic_response_pin_mismatch",
            ),
        ):
            with (
                self.subTest(error=error),
                self.assertRaisesRegex(ArtifactError, error),
            ):
                materialize_synthetic_inputs({**request, **options})
        for text, options, error in (
            ("free text", {}, "invalid_json"),
            ('[{"input":"one"}]', {}, "synthetic_response_count_mismatch"),
            (
                '[{"input":"one","expected":"golden"}]',
                {"count": 1},
                "invalid_synthetic_response_row",
            ),
            (
                '[{"input":"one","input":"duplicate"}]',
                {"count": 1},
                "duplicate_json_property",
            ),
            ('[{"input":"   "}]', {"count": 1}, "invalid_synthetic_response_input"),
            ('[{"turns":[1]}]', {"count": 1}, "invalid_synthetic_response_turns"),
            (RESPONSE, {"multi_turn": False}, "invalid_synthetic_response_input"),
        ):
            with (
                self.subTest(error=error),
                self.assertRaisesRegex(ArtifactError, error),
            ):
                materialize_synthetic_inputs(materialization_request(text, **options))

    def test_cli_and_authenticated_worker_materialize_identical_bytes(self):
        environment = {
            "PATH": os.environ["PATH"],
            "PYTHONPATH": str(PACKAGE / "src"),
            "OPEN_EVALS_PYTHON": sys.executable,
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        with patch.dict(os.environ, {"PYTHONPATH": environment["PYTHONPATH"]}):
            app = create_app(TOKEN)

        def post(route, value, token=TOKEN):
            raw = encode_artifact(value)
            status = []
            response = app(
                {
                    "PATH_INFO": "/v1/datasets/synthetic/" + route,
                    "REQUEST_METHOD": "POST",
                    "CONTENT_TYPE": "application/json",
                    "CONTENT_LENGTH": str(len(raw)),
                    "HTTP_AUTHORIZATION": f"Bearer {token}",
                    "wsgi.input": io.BytesIO(raw),
                },
                lambda response_status, _: status.append(response_status),
            )
            return status[0], b"".join(response)

        for source in (None, scenario_csv(), scenario_xlsx()):
            options = {} if source is None else {"scenario_source": source}
            for route, value in (
                ("plan", {**REQUEST, **options}),
                ("materialize", materialization_request(**options)),
            ):
                with self.subTest(route=route, source=source and source["format"]):
                    result = subprocess.run(
                        ["node", str(CLI), "engine", f"synthetic-inputs-{route}", "-"],
                        env=environment,
                        input=encode_artifact(value),
                        capture_output=True,
                        timeout=8,
                        check=True,
                    )
                    self.assertEqual(
                        post(route, deepcopy(value)), ("200 OK", result.stdout)
                    )
                    self.assertEqual(
                        post(route, value, "wrong-token")[0], "401 Unauthorized"
                    )
                    self.assertIn("fingerprint", json.loads(result.stdout))


if __name__ == "__main__":
    unittest.main()
