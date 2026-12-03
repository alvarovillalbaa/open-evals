"""Execute and replay pinned dataset preparation through the public interfaces."""

from __future__ import annotations

import csv
import json
import os
import shutil
import subprocess
import sys
import threading
import unittest
from base64 import b64encode
from hashlib import sha256
from importlib.util import find_spec
from io import BytesIO, StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from unittest.mock import patch
from wsgiref.simple_server import make_server
from zipfile import ZipFile

from open_evals_engine.artifacts import ArtifactError, encode_artifact, execute_plan
from open_evals_engine.dataset_coverage import (
    REQUEST_SCHEMA as COVERAGE_REQUEST_SCHEMA,
    audit_dataset_coverage,
)
from open_evals_engine.dataset_matrix import (
    REQUEST_SCHEMA as MATRIX_REQUEST_SCHEMA,
    prepare_dataset_matrix,
    verify_dataset_matrix,
)
from open_evals_engine.dataset_preparation import (
    FIXTURE_CLASSIFICATION_SCHEMA,
    GROUPED_FIXTURE_CLASSIFICATION_SCHEMA,
    REQUEST_SCHEMA,
    prepare_dataset,
    prepare_fixture_workspace,
    prepare_improvement_cohorts,
    project_pinned_dataset_rows,
    verify_prepared_dataset,
)
from open_evals_engine.worker_api import create_app

PACKAGE = Path(__file__).resolve().parents[1]
WORKER_ROOT = Path(os.environ.get("OPEN_EVALS_TEST_WORKER_ROOT", PACKAGE.parent.parent))
CLI = WORKER_ROOT / "apps" / "cli" / "bin" / "open-evals.mjs"
TOKEN = "dataset-preparation-fixture-token"
SHEET_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
DOC_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PART_REL = "http://schemas.openxmlformats.org/package/2006/relationships"


def request_fixture(
    text: str, *, kind: str = "golden", fmt: str = "jsonl", **options
) -> dict:
    return {
        "schema": REQUEST_SCHEMA,
        "dataset": {"name": "fixture", "kind": kind},
        "source": {
            "format": fmt,
            "text": text,
            "sha256": sha256(text.encode()).hexdigest(),
        },
        "target_scope": None,
        "include_golden_output": False,
        **options,
    }


def classified_row(role, row_id, value, *, group_id=None):
    return {
        "id": row_id,
        "input": value,
        "expected": {"value": 1},
        "metadata": {
            "critical": False,
            "data_classification": {
                "schema": (
                    FIXTURE_CLASSIFICATION_SCHEMA
                    if group_id is None
                    else GROUPED_FIXTURE_CLASSIFICATION_SCHEMA
                ),
                "datasetId": "fixtures/support",
                "generationMode": "synthetic_output",
                "sourceProvenance": "synthetic",
                "qualityRole": role,
                "evidenceRole": "evaluated_subject",
                "sensitivity": "internal",
                **({"groupId": group_id} if group_id is not None else {}),
            },
        },
    }


def proof(request):
    return {
        "request": request,
        "expected_fingerprint": prepare_dataset(request)["fingerprint"],
    }


def cohort_fixture():
    train = classified_row("train", "case-1", "request: reset access")
    valid = classified_row("validation", "case-2", "request: escalate an incident")
    held = classified_row("holdout", "case-3", "request: report an outage")
    training = proof(request_fixture(json.dumps(train) + "\n", kind="synthetic_seed"))
    rest = "\n".join(map(json.dumps, (valid, held))) + "\n"
    evaluation = proof(request_fixture(rest, kind="synthetic_seed"))
    return {"preparations": [training, evaluation]}, train


def csv_fixture() -> dict:
    return request_fixture(
        "\ufeffID;Input;Expected Output;Metadata\r\n"
        '001;"{""query"":""café""}";"0054\nconfirm";"{""provenance"":""approved""}"\r\n'
        '002;"{""query"":""draft""}";hidden;\r\n',
        fmt="csv",
        include_golden_output=True,
    )


def workbook_fixture(*, formula: bool = False, dtd: bool = False) -> dict:
    stream = BytesIO()
    with ZipFile(stream, "w") as archive:
        archive.writestr(
            "_rels/.rels",
            f'<Relationships xmlns="{PART_REL}"><Relationship Id="book"'
            f' Type="{DOC_REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>',
        )
        archive.writestr(
            "xl/workbook.xml",
            f'<workbook xmlns="{SHEET_NS}" xmlns:r="{DOC_REL}"><sheets>'
            '<sheet name="Cover" sheetId="1" r:id="cover"/>'
            '<sheet name="Eval Cases" sheetId="2" r:id="cases"/></sheets></workbook>',
        )
        archive.writestr(
            "xl/_rels/workbook.xml.rels",
            f'<Relationships xmlns="{PART_REL}">'
            f'<Relationship Id="cover" Type="{DOC_REL}/worksheet" Target="worksheets/cover.xml"/>'
            f'<Relationship Id="cases" Type="{DOC_REL}/worksheet" Target="/xl/worksheets/cases.xml"/>'
            f'<Relationship Id="strings" Type="{DOC_REL}/sharedStrings" Target="sharedStrings.xml"/>'
            "</Relationships>",
        )
        archive.writestr(
            "xl/sharedStrings.xml",
            f'<sst xmlns="{SHEET_NS}"><si><t>ID</t></si><si><t>Input</t></si>'
            "<si><t>Output</t></si><si><t>Expected Output</t></si><si><t>Metadata</t></si>"
            "<si><r><t>00</t></r><r><t>1</t></r></si><si><t>Context</t></si></sst>",
        )
        archive.writestr(
            "xl/worksheets/cover.xml",
            f'<worksheet xmlns="{SHEET_NS}"><sheetData/></worksheet>',
        )
        header = "".join(f'<c t="s"><v>{index}</v></c>' for index in (0, 1, 2, 3, 4, 6))
        first_input = (
            '<c r="B2"><f>1+1</f><v>2</v></c>'
            if formula
            else '<c r="B2" t="inlineStr"><is><t>{"query":"café"}</t></is></c>'
        )
        archive.writestr(
            "xl/worksheets/cases.xml",
            ("<!DOCTYPE worksheet>" if dtd else "")
            + f'<worksheet xmlns="{SHEET_NS}"><sheetData><row r="1">{header}</row>'
            f'<row r="2"><c r="A2" t="s"><v>5</v></c>{first_input}'
            '<c r="C2" t="b"><v>0</v></c><c r="D2" t="b"><v>0</v></c>'
            '<c r="E2" t="inlineStr"><is><t>{}</t></is></c>'
            '<c r="F2" t="inlineStr"><is><t>line_x000D_next _x005F_x000D_</t></is></c></row>'
            '<row r="4"><c r="A4" t="inlineStr"><is><t>002</t></is></c>'
            '<c r="B4" t="inlineStr"><is><t>{"query":"draft"}</t></is></c>'
            '<c r="C4"><v>0</v></c><c r="D4"><v>0</v></c></row>'
            "</sheetData></worksheet>",
        )
    data = stream.getvalue()
    return request_fixture(
        "",
        kind="synthetic_seed",
        source={
            "format": "xlsx",
            "base64": b64encode(data).decode("ascii"),
            "sheet": "Eval Cases",
            "sha256": sha256(data).hexdigest(),
            "json_columns": ["input"],
        },
    )


class DatasetPreparationTests(unittest.TestCase):
    def test_inventory_coverage_counts_pinned_rows_and_reports_gaps(self):
        def target(name, kind, rows, adversarial=0, references=0):
            return {
                "target": name,
                "kind": kind,
                "minimum_rows": rows,
                "minimum_adversarial_rows": adversarial,
                "minimum_reference_rows": references,
            }

        def binding(name, preparation):
            return {
                "target": name,
                "source": {
                    "request": preparation,
                    "expected_fingerprint": prepare_dataset(preparation)["fingerprint"],
                },
            }

        reference = request_fixture(
            '{"id":"fixture-a","input":"Sensitive fixture marker","expected":false}',
            kind="synthetic_seed",
        )
        copied = {**reference, "dataset": {"name": "copy", "kind": "synthetic_seed"}}
        adversarial = request_fixture(
            '{"id":"fixture-b","input":"Unexpected category"}',
            kind="adversarial",
        )
        valid = {
            "schema": COVERAGE_REQUEST_SCHEMA,
            "inventory": [
                target("translation", "llm_call", 1, references=1),
                target("assistant", "agent", 2, adversarial=1, references=1),
            ],
            "datasets": [
                binding("assistant", reference),
                binding("assistant", copied),
                binding("assistant", adversarial),
                binding("translation", reference),
            ],
        }
        covered = audit_dataset_coverage(valid)
        self.assertEqual(covered["decision"], "pass")
        self.assertEqual(
            [
                (
                    row["target"],
                    row["row_count"],
                    row["adversarial_count"],
                    row["reference_count"],
                )
                for row in covered["targets"]
            ],
            [("assistant", 2, 1, 1), ("translation", 1, 0, 1)],
        )
        self.assertEqual(
            covered,
            audit_dataset_coverage(
                {
                    **valid,
                    "inventory": valid["inventory"][::-1],
                    "datasets": valid["datasets"][::-1],
                }
            ),
        )
        self.assertNotIn(b"Sensitive fixture marker", encode_artifact(covered))
        self.assertNotIn(b"fixture-a", encode_artifact(covered))
        unbound = {
            **valid,
            "inventory": [*valid["inventory"], target("council", "system", 1)],
            "datasets": [
                valid["datasets"][0],
                valid["datasets"][1],
                valid["datasets"][3],
                binding("retired", adversarial),
            ],
        }
        incomplete = audit_dataset_coverage(unbound)
        self.assertEqual(incomplete["decision"], "fail")
        self.assertEqual(
            {row["target"]: row["unmet"] for row in incomplete["targets"]},
            {
                "assistant": ["minimum_rows", "minimum_adversarial_rows"],
                "council": ["minimum_rows"],
                "translation": [],
            },
        )
        self.assertEqual(incomplete["orphan_datasets"][0]["target"], "retired")
        self.assertNotEqual(
            incomplete["inventory_fingerprint"], covered["inventory_fingerprint"]
        )

        malformed = {
            **valid["datasets"][0],
            "source": {
                **valid["datasets"][0]["source"],
                "expected_fingerprint": "0" * 64,
            },
        }
        changed = binding(
            "assistant",
            request_fixture(
                '{"id":"fixture-a","input":"Changed","expected":true}',
                kind="synthetic_seed",
            ),
        )
        for datasets, error in (
            ([malformed], "prepared_dataset_fingerprint_mismatch"),
            ([valid["datasets"][0], changed], "conflicting_dataset_coverage_row"),
            ([valid["datasets"][0]] * 2, "duplicate_dataset_coverage_preparation"),
        ):
            with (
                self.subTest(error=error),
                self.assertRaisesRegex(ArtifactError, error),
            ):
                audit_dataset_coverage({**valid, "datasets": datasets})
        with self.assertRaisesRegex(ArtifactError, "duplicate_dataset_coverage_target"):
            audit_dataset_coverage({**valid, "inventory": valid["inventory"] * 2})
        self.check_cli_and_worker(reference, coverage=(valid, unbound))

    def test_pinned_row_selection_replays_exact_scope_and_order(self):
        fixture = request_fixture(
            json.dumps(
                [
                    {
                        "id": "alpha",
                        "input": "private fixture Alpha",
                        "trace": [{"name": "first"}, {"name": "second"}],
                    },
                    {
                        "id": "beta",
                        "input": "private fixture Beta",
                        "trace": [{"name": "third"}],
                    },
                ]
            ),
            kind="synthetic_seed",
            fmt="json",
            target_scope="agent_loop",
        )
        prepared = prepare_dataset(fixture)
        rows = {row["row_id"]: row for row in prepared["rows"]}
        request = {
            "schema": "open-evals-pinned-dataset-selection-request-v1",
            "source": {
                "request": fixture,
                "expected_fingerprint": prepared["fingerprint"],
            },
            "row_ids": ["beta", "alpha-2"],
            "row_limit": 2,
        }
        selected = project_pinned_dataset_rows(request)
        self.assertEqual(selected["row_ids"], ["beta", "alpha-2"])
        self.assertEqual(
            selected["rows_fingerprint"],
            sha256(encode_artifact([rows["beta"], rows["alpha-2"]])).hexdigest(),
        )
        self.assertNotIn("private fixture", json.dumps(selected))
        self.assertEqual(
            project_pinned_dataset_rows({**request, "row_ids": [], "row_limit": 1})[
                "row_ids"
            ],
            ["alpha"],
        )
        for invalid, message in (
            ({**request, "row_ids": ["unknown"]}, "Pinned sampling rows are missing"),
            ({**request, "row_limit": 1}, "Pinned row_limit does not match"),
            (
                {**request, "row_ids": ["beta", "beta"]},
                "invalid_pinned_dataset_selection",
            ),
            (
                {
                    **request,
                    "source": {**request["source"], "expected_fingerprint": "0" * 64},
                },
                "prepared_dataset_fingerprint_mismatch",
            ),
        ):
            with (
                self.subTest(message=message),
                self.assertRaisesRegex(ArtifactError, message),
            ):
                project_pinned_dataset_rows(invalid)

    def test_pinned_matrix_keeps_selected_fixture_rows_and_replays_scoring(self):
        fixture = request_fixture(
            ' {"id":"one","input":"A","output":{"decision":"deny"},'
            '"expected":{"decision":"deny"},"trace":[{"name":"fixture"}]}\n'
            '{"id":"two","input":"B","expected":{"decision":"ask"}}\n',
            kind="adversarial",
        )
        selection = {
            "schema": "open-evals-pinned-dataset-selection-request-v1",
            "source": proof(fixture),
            "row_ids": ["two", "one"],
            "row_limit": 2,
        }
        request = {
            "schema": MATRIX_REQUEST_SCHEMA,
            "selection": selection,
            "selection_fingerprint": project_pinned_dataset_rows(selection)[
                "fingerprint"
            ],
            "matrix": {
                "schema": "open-evals-engine-plan-v1",
                "eval_set": "decisions",
                "threshold": 100,
                "evaluators": [
                    {
                        "name": "decision",
                        "metric_id": "json_path_equals",
                        "threshold": 100,
                        "params": {
                            "path": "decision",
                            "expected": "$expected.decision",
                        },
                    }
                ],
            },
            "observations": [
                {"row_id": "one", "output": {"decision": "allow"}},
                {
                    "row_id": "two",
                    "output": {"decision": "ask"},
                    "trace": [{"name": "observed"}],
                },
            ],
        }
        prepared = prepare_dataset_matrix(request)
        plan = prepared["plan"]
        self.assertEqual(plan["dataset"], "fixture")
        self.assertEqual(plan["dataset_kind"], "adversarial")
        self.assertEqual(
            [
                (
                    row["row_id"],
                    row["input"],
                    row["expected"],
                    row["output"],
                    row["trace"],
                )
                for row in plan["rows"]
            ],
            [
                (
                    "two",
                    "B",
                    {"decision": "ask"},
                    {"decision": "ask"},
                    [{"name": "observed"}],
                ),
                ("one", "A", {"decision": "deny"}, {"decision": "allow"}, []),
            ],
        )
        self.assertEqual(
            prepare_dataset_matrix(
                {**request, "observations": request["observations"][::-1]}
            ),
            prepared,
        )
        result = execute_plan(plan)
        self.assertNotEqual(result["decision"], "pass")
        replay = {
            "request": request,
            "record": result,
            "expected_record_fingerprint": result["fingerprint"],
        }
        receipt = verify_dataset_matrix(replay)
        self.assertTrue(receipt["verified"])
        self.assertEqual(
            receipt["selection_fingerprint"], request["selection_fingerprint"]
        )
        observations = request["observations"]
        for edits, error in (
            (
                {"selection": {**selection, "row_ids": ["one", "two"]}},
                "selection_pin_mismatch",
            ),
            ({"observations": observations[:1]}, "membership_mismatch"),
            (
                {"observations": [observations[0], observations[0]]},
                "invalid_dataset_matrix_observation",
            ),
            (
                {
                    "observations": [
                        {**observations[0], "output": None},
                        observations[1],
                    ]
                },
                "invalid_dataset_matrix_observation",
            ),
            (
                {
                    "observations": [
                        {**observations[0], "row_id": "other"},
                        observations[1],
                    ]
                },
                "membership_mismatch",
            ),
            (
                {"matrix": {**request["matrix"], "dataset": "replacement"}},
                "unbound_template",
            ),
        ):
            with (
                self.subTest(edits=edits),
                self.assertRaisesRegex(ArtifactError, error),
            ):
                prepare_dataset_matrix({**request, **edits})

        corrected = {
            **request,
            "observations": [
                {**observations[0], "output": {"decision": "deny"}},
                observations[1],
            ],
        }
        accepted = execute_plan(prepare_dataset_matrix(corrected)["plan"])
        self.assertEqual(accepted["decision"], "pass")
        with self.assertRaisesRegex(ArtifactError, "dataset_matrix_plan_mismatch"):
            verify_dataset_matrix({**replay, "request": corrected})
        with self.assertRaisesRegex(
            ArtifactError, "dataset_matrix_record_pin_mismatch"
        ):
            verify_dataset_matrix(
                {**replay, "expected_record_fingerprint": accepted["fingerprint"]}
            )

        self.check_cli_and_worker(
            fixture,
            matrix_operations=(
                ("matrix-plan", request, prepared),
                ("matrix-verify", replay, receipt),
            ),
        )

    def test_verified_optimizer_cohorts_preserve_origin_through_format_and_revision(
        self,
    ):
        message, training = cohort_fixture()
        result = prepare_improvement_cohorts(message)
        fields = result["planFields"]
        row = fields["datasets"]["train"][0]
        origin = fields["dataClassification"]["rows"][row["id"]]["source"]
        self.assertEqual(origin["datasetId"], "fixtures/support")
        self.assertEqual(origin["rowId"], "case-1")
        self.assertEqual(
            origin["revisionSha256"],
            message["preparations"][0]["request"]["source"]["sha256"],
        )

        converted = StringIO()
        csv.writer(converted).writerows(
            [
                ("id", "input", "expected", "metadata"),
                (
                    "case-1",
                    "request: recover account access",
                    '{"value":1}',
                    json.dumps(training["metadata"]),
                ),
            ]
        )
        request = request_fixture(
            converted.getvalue(), kind="synthetic_seed", fmt="csv"
        )
        request["source"]["json_columns"] = ["expected"]
        new_proof = proof(request)
        revised = prepare_improvement_cohorts(
            {"preparations": [new_proof, message["preparations"][1]]}
        )
        self.assertNotEqual(revised["fingerprint"], result["fingerprint"])
        reloaded = revised["planFields"]
        self.assertEqual(reloaded["datasets"]["train"][0]["id"], row["id"])
        self.assertEqual(
            reloaded["dataClassification"]["rows"][row["id"]]["source"][
                "revisionSha256"
            ],
            request["source"]["sha256"],
        )
        with self.assertRaisesRegex(
            ArtifactError, "duplicate_classified_fixture_source_row"
        ):
            prepare_improvement_cohorts(
                {"preparations": [*message["preparations"], new_proof]}
            )

        original = message["preparations"][0]
        workspace = prepare_fixture_workspace(
            {
                "verification": original,
                "destination": {
                    "workspaceId": "fixture-workspace",
                    "datasetId": "11111111-1111-4111-8111-111111111111",
                    "versionId": "22222222-2222-4222-8222-222222222222",
                    "version": 1,
                    "expectedVersionId": None,
                    "name": "Classified fixtures",
                },
            }
        )
        stored = json.loads(workspace["draft"]["sourceText"])
        self.assertEqual(
            stored["metadata"]["data_classification"],
            training["metadata"]["data_classification"],
        )

        self.check_cli_and_worker(original["request"], optimizer=(message, result))
        self.check_optimizer_cli(fields)

    def test_grouped_optimizer_cohorts_protect_related_rows_across_sources(self):
        def source(*rows):
            return proof(
                request_fixture(
                    "\n".join(map(json.dumps, rows)) + "\n", kind="synthetic_seed"
                )
            )

        train = classified_row("train", "case-1", "Reset access", group_id="access")
        valid = classified_row("validation", "case-2", "Escalate", group_id="incident")
        held = classified_row(
            "holdout", "case-3", "Report an outage", group_id="outage"
        )
        variant = classified_row(
            "holdout", "case-4", "Service is down", group_id="outage"
        )
        variant["metadata"]["data_classification"]["datasetId"] = "fixtures/variants"
        first = source(train, held)
        message = {"preparations": [first, source(valid, variant)]}
        result = prepare_improvement_cohorts(message)
        fields = result["planFields"]
        self.assertEqual(
            fields["dataClassification"]["schema"],
            "open-evals-improvement-data-classification-v2",
        )
        self.assertEqual(
            [
                fields["dataClassification"]["rows"][row["id"]]["groupId"]
                for row in fields["datasets"]["holdout"]
            ],
            ["outage", "outage"],
        )
        self.check_cli_and_worker(first["request"], optimizer=(message, result))
        self.check_optimizer_cli(fields)

        for replacement, error in [
            (
                classified_row("validation", "case-2", "Escalate"),
                "improvement_dataset_requires_complete_groups",
            ),
            (
                classified_row("validation", "case-2", "Escalate", group_id="outage"),
                "improvement_dataset_group_crosses_splits",
            ),
        ]:
            with (
                self.subTest(error=error),
                self.assertRaisesRegex(ArtifactError, error),
            ):
                prepare_improvement_cohorts(
                    {"preparations": [first, source(replacement, variant)]}
                )

        classification = train["metadata"]["data_classification"]
        for change, error in [
            (
                {"schema": FIXTURE_CLASSIFICATION_SCHEMA},
                "invalid_fixture_data_classification",
            ),
            ({"groupId": "invalid group"}, "invalid_artifact_identifier"),
        ]:
            with (
                self.subTest(change=change),
                patch.dict(classification, change),
                self.assertRaisesRegex(ArtifactError, error),
            ):
                source(train)
        del classification["groupId"]
        with self.assertRaisesRegex(
            ArtifactError, "invalid_fixture_data_classification"
        ):
            source(train)

    def test_classified_optimizer_cohorts_reject_unapproved_and_ambiguous_sources(self):
        message, row = cohort_fixture()
        for key, replacement in [
            ("sourceProvenance", "real_client"),
            ("sensitivity", "restricted_personal"),
            ("evidenceRole", "hidden_oracle"),
        ]:
            with (
                self.subTest(key=key),
                patch.dict(row["metadata"]["data_classification"], {key: replacement}),
                self.assertRaisesRegex(
                    ArtifactError, "invalid_fixture_data_classification"
                ),
            ):
                prepare_dataset(request_fixture(json.dumps(row), kind="synthetic_seed"))
        with self.assertRaisesRegex(
            ArtifactError, "classified_fixture_source_id_mismatch"
        ):
            prepare_dataset(
                request_fixture(
                    json.dumps(
                        {**row, "metadata": {**row["metadata"], "id": "other-row"}}
                    ),
                    kind="synthetic_seed",
                )
            )
        with self.assertRaisesRegex(ArtifactError, "invalid_artifact_identifier"):
            prepare_dataset(
                request_fixture(
                    json.dumps(
                        {key: value for key, value in row.items() if key != "id"}
                    ),
                    kind="synthetic_seed",
                )
            )
        for change, options, error in (
            ({"context": "essential context"}, {}, "invalid_improvement_dataset_row"),
            ({"expected": {"nested": {}}}, {}, "invalid_improvement_dataset_row"),
            (
                {},
                {"target_scope": "single_message"},
                "improvement_dataset_requires_unprojected_rows",
            ),
            (
                {},
                {"kind": "golden", "include_golden_output": True},
                "invalid_improvement_dataset_row",
            ),
            (
                {"metadata": {"critical": True}},
                {},
                "improvement_dataset_requires_classified_rows",
            ),
        ):
            fixture = proof(
                request_fixture(
                    json.dumps({**row, **change}),
                    **({"kind": "synthetic_seed"} | options),
                )
            )
            with (
                self.subTest(error=error),
                self.assertRaisesRegex(ArtifactError, error),
            ):
                prepare_improvement_cohorts(
                    {"preparations": [fixture, message["preparations"][1]]}
                )
        changed = {**message["preparations"][0], "expected_fingerprint": "0" * 64}
        with self.assertRaisesRegex(
            ArtifactError, "prepared_dataset_fingerprint_mismatch"
        ):
            prepare_improvement_cohorts(
                {"preparations": [changed, message["preparations"][1]]}
            )

    def test_golden_reference_visibility_keeps_exact_source_and_case_pins(self):
        text = (
            '\ufeff{"id":"same","input":"café","output":"draft"}\r\n'
            '{"id":"same","input":"b","output":false,"metadata":{"provenance":"approved"}}\r\n'
        )
        request = request_fixture(text, include_golden_output=True)
        record = prepare_dataset(request)
        self.assertEqual(record["source"]["sha256"], sha256(text.encode()).hexdigest())
        self.assertEqual([row["row_id"] for row in record["rows"]], ["same", "same-2"])
        withheld, approved = record["rows"]
        self.assertIsNone(withheld["expected"])
        self.assertIsNone(withheld["output"])
        self.assertEqual(
            withheld["metadata"]["expected_withheld_reason"], "provenance_not_approved"
        )
        self.assertIs(approved["expected"], False)
        hidden = prepare_dataset({**request, "include_golden_output": False})
        self.assertIsNone(hidden["rows"][1]["expected"])
        self.assertNotEqual(hidden["fingerprint"], record["fingerprint"])
        self.assertTrue(
            verify_prepared_dataset(
                {"request": request, "expected_fingerprint": record["fingerprint"]}
            )["verified"]
        )

    def test_scope_projection_preserves_loop_lineage_and_feeds_matrix_execution(self):
        data = [
            {
                "id": "travel",
                "input": "Has it arrived?",
                "output": "Arrived",
                "expected": "Arrived",
                "history": [{"role": "user"}],
                "trace": [{"name": "lookup_status"}, {"name": "handoff-reviewer"}],
            }
        ]
        text = json.dumps(data)
        request = request_fixture(
            text, fmt="json", kind="synthetic_seed", target_scope="agent_loop"
        )
        rows = prepare_dataset(request)["rows"]
        self.assertEqual([row["row_id"] for row in rows], ["travel", "travel-2"])
        self.assertEqual(
            [row["metadata"]["source_row_id"] for row in rows], ["travel", "travel"]
        )
        self.assertEqual([row["metadata"]["loop_index"] for row in rows], [0, 1])
        self.assertEqual([row["history"] for row in rows], [[], []])
        self.assertEqual([len(row["trace"]) for row in rows], [1, 1])
        plan = json.loads(
            (PACKAGE / "examples" / "deterministic-plan.json").read_bytes()
        )
        result = execute_plan({**plan, "rows": rows})
        self.assertEqual(result["decision"], "pass")
        message = prepare_dataset({**request, "target_scope": "single_message"})
        self.assertEqual(message["rows"][0]["trace"], [])

    def test_bad_source_projection_and_replay_fail_closed(self):
        valid = request_fixture('{"input":"fixture"}')
        failures = [
            (
                request_fixture('{"input":"one","input":"two"}'),
                "duplicate_json_property",
            ),
            (request_fixture('{"input":NaN}'), "invalid_json_number"),
            (
                request_fixture(
                    '{"input":"fixture","metadata":{"source_kind":"production_snapshot"}}'
                ),
                "dataset_row_provenance_outside_fixture_policy",
            ),
            (request_fixture(r'{"input":"\ud800"}'), "invalid_dataset_row_encoding"),
            (request_fixture('{"legacy_column":"fixture"}'), "invalid_dataset_row"),
            (
                request_fixture('{"input":"fixture","trace":"not-a-list"}'),
                "invalid_dataset_row_evidence",
            ),
            (
                {**valid, "target_scope": "multi_agent"},
                "dataset_scope_produced_no_rows",
            ),
            (
                {**valid, "source": {**valid["source"], "text": '{"input":"changed"}'}},
                "dataset_source_pin_mismatch",
            ),
        ]
        for request, error in failures:
            with (
                self.subTest(error=error),
                self.assertRaisesRegex(ArtifactError, error),
            ):
                prepare_dataset(request)
        with self.assertRaisesRegex(
            ArtifactError, "prepared_dataset_fingerprint_mismatch"
        ):
            verify_prepared_dataset(
                {"request": valid, "expected_fingerprint": "0" * 64}
            )

    def test_node_cli_and_self_hosted_worker_return_the_same_preparation_and_replay(
        self,
    ):
        fixture = request_fixture(
            '{"id":"fixture","input":"café","expected":"hidden"}\n'
        )
        self.check_cli_and_worker(fixture)

    def test_yaml_requires_its_explicit_decoder(self):
        with (
            patch.dict(sys.modules, {"yaml": None}),
            self.assertRaisesRegex(ArtifactError, "dataset_yaml_decoder_unavailable"),
        ):
            prepare_dataset(request_fixture("- input: sample\n", fmt="yaml"))

    @unittest.skipUnless(find_spec("yaml"), "YAML fixture decoder is optional")
    def test_yaml_preparation_uses_original_bytes_and_case_policy(self):
        text = (
            "\ufeff# Reviewed fixtures\r\n"
            "- id: 001\r\n"
            "  input: {query: café, pending: false, date: 2026-11-25, amount: 1.25}\r\n"
            '  expected: "false"\r\n'
            "  metadata: {provenance: approved}\r\n"
            "- id: 002\r\n"
            "  input: |-\r\n"
            "    Yes\r\n"
            "    continue\r\n"
            "  expected: hidden\r\n"
        )
        request = request_fixture(text, fmt="yaml", include_golden_output=True)
        record = prepare_dataset(request)
        self.assertEqual(
            record["source"],
            {"format": "yaml", "sha256": sha256(text.encode()).hexdigest()},
        )
        self.assertEqual([row["row_id"] for row in record["rows"]], ["001", "002"])
        first, second = record["rows"]
        self.assertEqual(
            first["input"],
            {
                "query": "café",
                "pending": False,
                "date": "2026-11-25",
                "amount": 1.25,
            },
        )
        self.assertEqual(first["expected"], "false")
        self.assertEqual(second["input"], "Yes\ncontinue")
        self.assertIsNone(second.get("expected"))
        self.check_cli_and_worker(request)

        def changed(source):
            return {**request, "source": {**request["source"], **source}}

        with self.assertRaisesRegex(ArtifactError, "dataset_source_pin_mismatch"):
            prepare_dataset(changed({"text": text + "\n"}))
        edited = request_fixture(text + "\n", fmt="yaml", include_golden_output=True)
        with self.assertRaisesRegex(
            ArtifactError, "prepared_dataset_fingerprint_mismatch"
        ):
            verify_prepared_dataset(
                {"request": edited, "expected_fingerprint": record["fingerprint"]}
            )

    @unittest.skipUnless(find_spec("yaml"), "YAML fixture decoder is optional")
    def test_yaml_rejects_ambiguous_or_out_of_scope_evidence(self):
        for text, error in (
            ("- input: {a: 1, a: 2}\n", "duplicate_dataset_yaml_key"),
            (
                "- input: &first one\n- input: *first\n",
                "dataset_yaml_requires_literal_nodes",
            ),
            ("- input: !!str true\n", "dataset_yaml_requires_literal_nodes"),
            ("- input: {<<: other}\n", "invalid_dataset_yaml_key"),
            ("- input: {[a, b]: value}\n", "invalid_dataset_yaml_key"),
            ("- input: one\n---\n- input: two\n", "invalid_dataset_yaml"),
            (f"- input: {'[' * 35}0{']' * 35}\n", "dataset_yaml_outside_limits"),
            ("- input: 1e999\n", "invalid_json_number"),
            (
                "- input: data\n  metadata: {source_kind: production}\n",
                "dataset_row_provenance_outside_fixture_policy",
            ),
        ):
            with (
                self.subTest(error=error),
                self.assertRaisesRegex(ArtifactError, error),
            ):
                prepare_dataset(request_fixture(text, fmt="yaml"))

    def test_csv_uses_pinned_tabular_types_and_reuses_golden_visibility(self):
        fixture = csv_fixture()
        fixture["source"].update(delimiter=";", json_columns=["input"])
        result = prepare_dataset(fixture)
        self.assertEqual(
            result["source"],
            {
                "format": "csv",
                "sha256": fixture["source"]["sha256"],
                "delimiter": ";",
                "json_columns": ["input"],
            },
        )
        self.assertEqual([row["row_id"] for row in result["rows"]], ["001", "002"])
        self.assertEqual(result["rows"][0]["input"], {"query": "café"})
        self.assertEqual(result["rows"][0]["expected"], "0054\nconfirm")
        self.assertIsNone(result["rows"][1]["expected"])
        self.assertIsNone(result["rows"][0]["output"])
        text = json.dumps(
            [
                {
                    "id": "001",
                    "input": {"query": "café"},
                    "expected": "0054\nconfirm",
                    "metadata": {"provenance": "approved"},
                },
                {"id": "002", "input": {"query": "draft"}, "expected": "hidden"},
            ]
        )
        equivalent = prepare_dataset(
            request_fixture(text, fmt="json", include_golden_output=True)
        )
        self.assertEqual(result["rows_fingerprint"], equivalent["rows_fingerprint"])
        self.assertNotEqual(result["fingerprint"], equivalent["fingerprint"])
        self.check_cli_and_worker(fixture)

    def test_csv_rejects_ambiguous_tables_and_invalid_fixture_metadata(self):
        failures = [
            ("Input,Expected,Expected Output\na,b,c", {}, "invalid_tabular_header"),
            ("Input,Provenance\na,b", {}, "invalid_tabular_header"),
            ("Input,Output\na,b,c", {}, "invalid_tabular_row_width"),
            ('Input\n"unclosed', {}, "invalid_dataset_csv"),
            ("Input\na", {"delimiter": "|"}, "invalid_dataset_csv_delimiter"),
            (
                "Input\na",
                {"json_columns": ["expected"]},
                "invalid_tabular_json_columns",
            ),
            (
                'Input,Metadata\na,"{""source_kind"":""historical""}"',
                {},
                "dataset_row_provenance_outside_fixture_policy",
            ),
            ('Input,Trace\na,"{}"', {}, "invalid_dataset_row_evidence"),
            (
                'Input,Metadata\na,"{""key"":1,""key"":2}"',
                {},
                "duplicate_json_property",
            ),
        ]
        for source, options, error in failures:
            with (
                self.subTest(error=error),
                self.assertRaisesRegex(ArtifactError, error),
            ):
                request = request_fixture(source, fmt="csv")
                request["source"].update(options)
                prepare_dataset(request)

    def test_xlsx_replays_the_selected_sheet_and_preserves_scalar_types(self):
        fixture = workbook_fixture()
        result = prepare_dataset(fixture)
        self.assertEqual(result["source"]["sheet"], "Eval Cases")
        self.assertEqual(result["source"]["sha256"], fixture["source"]["sha256"])
        self.assertEqual([row["row_id"] for row in result["rows"]], ["001", "002"])
        self.assertEqual(result["rows"][0]["input"], {"query": "café"})
        self.assertIs(result["rows"][0]["expected"], False)
        self.assertEqual(result["rows"][0]["context"], "line\rnext _x000D_")
        self.assertIs(type(result["rows"][1]["output"]), int)
        self.assertEqual(result["rows"][1]["output"], 0)
        self.check_cli_and_worker(fixture)

    def test_xlsx_rejects_unpinned_bytes_wrong_sheets_formulas_and_unsafe_xml(self):
        fixture = workbook_fixture()
        source = fixture["source"]
        failures = [
            ({**source, "base64": "!invalid"}, "invalid_dataset_preparation_source"),
            ({**source, "sha256": "0" * 64}, "dataset_source_pin_mismatch"),
            ({**source, "sheet": "Missing"}, "xlsx_dataset_sheet_not_found"),
            (
                workbook_fixture(formula=True)["source"],
                "invalid_xlsx_formula_or_error_cell",
            ),
            (workbook_fixture(dtd=True)["source"], "invalid_dataset_xlsx"),
        ]
        stream = BytesIO()
        with ZipFile(stream, "w") as archive:
            for number in range(129):
                archive.writestr(f"entry-{number}", b"")
        data = stream.getvalue()
        failures.append(
            (
                {
                    **source,
                    "base64": b64encode(data).decode(),
                    "sha256": sha256(data).hexdigest(),
                },
                "xlsx_dataset_archive_outside_limits",
            )
        )
        for changed, error in failures:
            with (
                self.subTest(error=error),
                self.assertRaisesRegex(ArtifactError, error),
            ):
                prepare_dataset({**fixture, "source": changed})

    def test_workspace_draft_replays_source_and_carries_only_reference_answers(self):
        fixture = request_fixture(
            '{"id":"a","input":"test","expected":"reference","output":"observed-only","trace":[{"name":"archived-call"}],"metadata":{"provenance":"approved"}}\n'
            '{"id":"b","input":"next","expected":"hidden","output":"private"}\n',
            include_golden_output=True,
        )
        record = prepare_dataset(fixture)
        destination = {
            "workspaceId": "sample-workspace",
            "datasetId": "11111111-1111-4111-8111-111111111111",
            "versionId": "22222222-2222-4222-8222-222222222222",
            "version": 1,
            "expectedVersionId": None,
            "name": "Prepared fixtures",
        }
        verify = {"request": fixture, "expected_fingerprint": record["fingerprint"]}
        message = {"verification": verify, "destination": destination}
        result = prepare_fixture_workspace(message)
        first, second = [
            json.loads(row) for row in result["draft"]["sourceText"].splitlines()
        ]
        self.assertEqual(first["expectedOutput"], "reference")
        self.assertEqual(first["reviewStatus"], "synthetic")
        self.assertNotIn("expectedOutput", second)
        self.assertEqual(second["reviewStatus"], "synthetic")
        self.assertNotIn("observed-only", result["draft"]["sourceText"])
        self.assertNotIn("private", result["draft"]["sourceText"])
        self.assertNotIn("traceFixture", first)
        self.assertNotIn("traceFixture", second)
        golden_fixture = request_fixture(
            fixture["source"]["text"].splitlines()[0], include_golden_output=True
        )
        golden = prepare_fixture_workspace(
            {
                "destination": destination,
                "verification": {
                    "request": golden_fixture,
                    "expected_fingerprint": prepare_dataset(golden_fixture)[
                        "fingerprint"
                    ],
                },
            }
        )
        approved = json.loads(golden["draft"]["sourceText"])
        self.assertEqual(approved["reviewStatus"], "golden")
        self.assertEqual(approved["traceFixture"], [{"name": "archived-call"}])
        self.assertEqual(
            first["metadata"]["fixture_preparation"]["source_sha256"],
            fixture["source"]["sha256"],
        )
        with self.assertRaisesRegex(
            ArtifactError, "prepared_dataset_fingerprint_mismatch"
        ):
            prepare_fixture_workspace(
                {
                    **message,
                    "verification": {**verify, "expected_fingerprint": "0" * 64},
                }
            )
        self.check_cli_and_worker(fixture, workspace_draft=(message, result))

    def check_optimizer_cli(self, fields):
        example = WORKER_ROOT / "apps/cli/examples/optimizer-probe"
        entry = json.loads((example / "registry.json").read_bytes())["campaigns"][1]
        entry["plan"].update(fields)
        with TemporaryDirectory(prefix="open-evals-prepared-optimizer-") as temporary:
            folder = Path(temporary)
            shutil.copyfile(example / "driver.mjs", folder / "driver.mjs")
            registry = folder / "registry.json"
            registry.write_text(
                json.dumps(
                    {
                        "schema": "open-evals-improvement-registry-v1",
                        "campaigns": [entry],
                    }
                )
            )
            bind = subprocess.run(
                [
                    "node",
                    "--input-type=module",
                    "-e",
                    """
                    import {pathToFileURL} from 'node:url';
                    import {readFileSync} from 'node:fs';
                    const {improvementBinding} = await import(pathToFileURL(process.argv[2]));
                    const {campaigns: [entry]} = JSON.parse(readFileSync(process.argv[1]));
                    const {campaignId, bindingFingerprint} =
                      improvementBinding(entry.campaignId, entry.plan, entry.driver.sha256);
                    process.stdout.write(JSON.stringify({campaignId, bindingFingerprint}));
                """,
                    str(registry),
                    str(WORKER_ROOT / "packages/core/src/improvement-evidence.mjs"),
                ],
                capture_output=True,
                check=True,
                timeout=10,
            )
            campaign = subprocess.run(
                [
                    "node",
                    str(CLI),
                    "system",
                    "improve",
                    "-",
                    "--improvement-registry",
                    str(registry),
                ],
                input=bind.stdout,
                capture_output=True,
                check=True,
                timeout=15,
            )
            artifact = json.loads(campaign.stdout)
            self.assertTrue(artifact["result"]["improved"])
            self.assertEqual(
                artifact["plan"]["dataClassification"], fields["dataClassification"]
            )
            replay = subprocess.run(
                ["node", str(CLI), "system", "verify", "-"],
                input=campaign.stdout,
                capture_output=True,
                check=True,
                timeout=15,
            )
            self.assertTrue(json.loads(replay.stdout)["verified"])

    def check_cli_and_worker(
        self,
        fixture: dict,
        *,
        workspace_draft=None,
        optimizer=None,
        coverage=(),
        matrix_operations=(),
    ):
        expected = prepare_dataset(fixture)
        verify = {"request": fixture, "expected_fingerprint": expected["fingerprint"]}
        payloads = [
            ("prepare", fixture, expected),
            ("verify", verify, verify_prepared_dataset(verify)),
        ]
        if workspace_draft is not None:
            payloads.append(("workspace-draft", *workspace_draft))
        if optimizer is not None:
            payloads.append(("improvement-cohorts", *optimizer))
        payloads.extend(
            ("coverage", item, audit_dataset_coverage(item)) for item in coverage
        )
        payloads.extend(matrix_operations)
        pin = os.environ.get("OPEN_EVALS_TEST_ENGINE_PIN")
        environment = {
            **os.environ,
            "OPEN_EVALS_PYTHON": sys.executable,
            "PYTHONPATH": "" if pin else str(PACKAGE / "src"),
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        with make_server(
            "127.0.0.1",
            0,
            create_app(TOKEN, distribution_pin=Path(pin) if pin else None),
        ) as server:
            origin = f"http://127.0.0.1:{server.server_port}"
            watcher = threading.Thread(target=server.serve_forever, daemon=True)
            watcher.start()
            try:
                self.assertEqual(
                    self.post(origin, "prepare", fixture, token=None)[0], 401
                )
                for operation, message, response in payloads:
                    with self.subTest(operation=operation):
                        cli = subprocess.run(
                            ["node", str(CLI), "engine", f"dataset-{operation}", "-"],
                            input=encode_artifact(message),
                            capture_output=True,
                            env=environment,
                            timeout=10,
                        )
                        self.assertEqual(
                            cli.returncode,
                            3
                            if operation == "coverage"
                            and response["decision"] == "fail"
                            else 0,
                            cli.stderr.decode(),
                        )
                        status, body = self.post(origin, operation, message)
                        self.assertEqual(status, 200)
                        self.assertEqual(body, cli.stdout)
                        self.assertEqual(body, encode_artifact(response) + b"\n")
                self.assertEqual(
                    self.post(
                        origin, "verify", {**verify, "expected_fingerprint": "0" * 64}
                    )[0],
                    422,
                )
                if matrix_operations:
                    operation, message, _ = matrix_operations[0]
                    wrong = {**message, "selection_fingerprint": "0" * 64}
                    self.assertEqual(
                        self.post(origin, operation, message, token=None)[0], 401
                    )
                    self.assertEqual(self.post(origin, operation, wrong)[0], 422)
                if coverage:
                    report_request = coverage[0]
                    self.assertEqual(
                        self.post(origin, "coverage", report_request, token=None)[0],
                        401,
                    )
                    first = report_request["datasets"][0]
                    wrong = {
                        **report_request,
                        "datasets": [
                            {
                                **first,
                                "source": {
                                    **first["source"],
                                    "expected_fingerprint": "0" * 64,
                                },
                            }
                        ],
                    }
                    self.assertEqual(self.post(origin, "coverage", wrong)[0], 422)
                if optimizer is not None:
                    message, _ = optimizer
                    self.assertEqual(
                        self.post(origin, "improvement-cohorts", message, token=None)[
                            0
                        ],
                        401,
                    )
                    wrong = {
                        "preparations": [
                            {
                                **message["preparations"][0],
                                "expected_fingerprint": "0" * 64,
                            },
                            *message["preparations"][1:],
                        ]
                    }
                    self.assertEqual(
                        self.post(origin, "improvement-cohorts", wrong)[0], 422
                    )
            finally:
                server.shutdown()
                watcher.join(timeout=5)

    @staticmethod
    def post(
        origin: str, operation: str, data: dict, token: str | None = TOKEN
    ) -> tuple[int, bytes]:
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        request = Request(
            f"{origin}/v1/datasets/{operation}",
            data=encode_artifact(data),
            headers=headers,
        )
        try:
            with urlopen(request, timeout=9) as response:
                return response.status, response.read()
        except HTTPError as error:
            with error:
                return error.code, error.read()
