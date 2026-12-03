"""Verify byte-preserving dataset revision materialization and public replay."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import unittest
from copy import deepcopy
from hashlib import sha256
from pathlib import Path
from urllib.request import Request, urlopen
from wsgiref.simple_server import make_server

from open_evals_engine import __file__ as ENGINE_MODULE
from open_evals_engine.artifacts import ArtifactError, encode_artifact
from open_evals_engine.benchmark_adaptation import (
    REQUEST_SCHEMA as ADAPTATION_REQUEST_SCHEMA,
    prepare_benchmark_adaptation,
    verify_benchmark_adaptation,
)
from open_evals_engine.benchmark_derivation import (
    RECIPE_SCHEMA,
    replay_benchmark_derivation,
)
from open_evals_engine.dataset_revision_artifact import (
    REQUEST_SCHEMA,
    prepare_dataset_revision,
    prepare_dataset_revision_workspace,
    verify_dataset_revision,
)
from open_evals_engine.worker_api import create_app

PACKAGE = Path(__file__).resolve().parents[1]
CLI = PACKAGE.parent.parent / "apps/cli/bin/open-evals.mjs"
TOKEN = "local-dataset-revision-fixture-token"
DESTINATION = {
    "workspaceId": "reviewed-fixture-workspace",
    "datasetId": "11111111-1111-4111-8111-111111111111",
    "versionId": "22222222-2222-4222-8222-222222222222",
    "version": 1,
    "expectedVersionId": None,
    "name": "Reviewed fixture",
}


def row(case_id: str) -> dict:
    return {
        "input": {"request": "Confirm arrival", "value": 1.0},
        "expected": "café",
        "metadata": {
            "id": case_id,
            "provenance": "approved",
            "creator": "fixture-author",
            "reviewer": "fixture-reviewer",
            "approved_at": "2026-11-21T00:00:00Z",
            "source_reason": "reviewed fixture",
        },
    }


def fixture(entries: list[dict]) -> dict:
    text = "".join(json.dumps(item, ensure_ascii=False) + "\r\n" for item in entries)
    return {
        "schema": REQUEST_SCHEMA,
        "dataset_key": "reviewed-confirmations",
        "role": "golden",
        "sensitivity": "internal",
        "prompt_package_checksum": "a" * 64,
        "source": {
            "filename": "cases.jsonl",
            "text": text,
            "sha256": sha256(text.encode()).hexdigest(),
            "ref": "fixtures/cases.jsonl",
            "version": "git:reviewed",
            "license": "fixture-only",
        },
    }


def workspace_request(request: dict) -> dict:
    record = prepare_dataset_revision(request)
    return {
        "verification": {
            "request": request,
            "record": record,
            "expected_fingerprint": record["fingerprint"],
        },
        "destination": DESTINATION,
    }


def adaptation_revision(entries, key):
    request = {**fixture(entries), "dataset_key": key}
    return {
        "request": request,
        "expected_fingerprint": prepare_dataset_revision(request)["fingerprint"],
    }


def adaptation_fixture():
    parent = [
        row(name)
        for name in (
            "keep",
            "change",
            "break-up",
            "combine-a",
            "combine-b",
            "drop",
            "out-of-scope",
        )
    ]
    child = [
        row("preserved"),
        {**row("changed"), "expected": "nuevo"},
        row("split-a"),
        row("split-b"),
        row("merged"),
        row("local"),
    ]
    return adaptation_request(parent, child)


def adaptation_request(parent, child):
    relations = [
        ("retained", ["keep"], ["preserved"]),
        ("transformed", ["change"], ["changed"]),
        ("split", ["break-up"], ["split-a", "split-b"]),
        ("merged", ["combine-a", "combine-b"], ["merged"]),
        ("excluded", ["drop"], []),
        ("not_applicable", ["out-of-scope"], []),
        ("new_local_task", [], ["local"]),
    ]
    return {
        "schema": ADAPTATION_REQUEST_SCHEMA,
        "parent": adaptation_revision(parent, "upstream-demo"),
        "child": adaptation_revision(child, "local-adaptation"),
        "transformation": {"ref": "fixtures/adapt.py", "sha256": "b" * 64},
        "lineage": [
            {"kind": kind, "parent_rows": parents, "child_rows": children}
            for kind, parents, children in relations
        ],
    }


def derivation_fixture():
    parent = [
        row("keep"),
        row("change"),
        {**row("break-up"), "input": {"parts": ["North", "South"]}},
        {**row("combine-a"), "input": "North"},
        {**row("combine-b"), "input": "South"},
        row("drop"),
        row("out-of-scope"),
    ]
    child = [
        row("preserved"),
        {**row("changed"), "expected": "nuevo"},
        {**row("split-a"), "input": "North"},
        {**row("split-b"), "input": "South"},
        {**row("merged"), "input": {"regions": ["North", "South"]}},
        row("local"),
    ]
    recipe = {
        "schema": RECIPE_SCHEMA,
        "outputs": {
            "changed": {"base": "change", "fields": {"expected": {"literal": "nuevo"}}},
            "split-a": {
                "base": "break-up",
                "fields": {
                    "input": {
                        "ref": {"row_id": "break-up", "path": ["input", "parts", 0]}
                    },
                },
            },
            "split-b": {
                "base": "break-up",
                "fields": {
                    "input": {
                        "ref": {"row_id": "break-up", "path": ["input", "parts", 1]}
                    },
                },
            },
            "merged": {
                "base": "combine-a",
                "fields": {
                    "input": {
                        "object": {
                            "regions": {
                                "array": [
                                    {"ref": {"row_id": "combine-a", "path": ["input"]}},
                                    {"ref": {"row_id": "combine-b", "path": ["input"]}},
                                ],
                            },
                        },
                    },
                },
            },
            "local": {
                "fields": {
                    "input": {"literal": child[-1]["input"]},
                    "expected": {"literal": "café"},
                    "metadata": {
                        "literal": {
                            "dataset_kind": "golden",
                            "dataset_required": True,
                            "dataset_role": "golden",
                            "evaluator_names": [],
                            "source_kind": "static",
                        },
                    },
                },
            },
        },
    }
    return adaptation_request(parent, child), recipe


def derivation_proof(request, recipe):
    recipe_text = json.dumps(recipe, ensure_ascii=False, indent=2) + "\n"
    request = {
        **request,
        "transformation": {
            "ref": "fixtures/row-recipe.json",
            "sha256": sha256(recipe_text.encode()).hexdigest(),
        },
    }
    record = prepare_benchmark_adaptation(request)
    return {
        "proof": {
            "request": request,
            "record": record,
            "expected_fingerprint": record["fingerprint"],
        },
        "recipe_text": recipe_text,
    }


class DatasetRevisionTests(unittest.TestCase):
    def test_workspace_preserves_revision_lineage_and_requires_fresh_observations(self):
        candidate = {
            **row("observed"),
            "output": "archived failed answer",
            "trace": [{"name": "archived_tool"}],
        }
        request = workspace_request({**fixture([candidate]), "role": "adversarial"})
        result = prepare_dataset_revision_workspace(request)
        projection = json.loads(result["draft"]["sourceText"])
        self.assertEqual(result["workspaceId"], DESTINATION["workspaceId"])
        self.assertEqual(
            result["revisionFingerprint"],
            request["verification"]["expected_fingerprint"],
        )
        self.assertEqual(projection["rowKey"], "observed")
        self.assertEqual(projection["reviewStatus"], "synthetic")
        self.assertEqual(projection["expectedOutput"], "café")
        self.assertEqual(
            projection["metadata"]["reviewed_revision"]["role"], "adversarial"
        )
        self.assertNotIn("traceFixture", projection)
        self.assertNotIn("archived failed answer", result["draft"]["sourceText"])
        self.assertNotIn("archived_tool", result["draft"]["sourceText"])

    def test_workspace_rejects_oversized_revision_and_reserved_lineage(self):
        oversized = workspace_request(fixture([row(f"row-{i}") for i in range(101)]))
        with self.assertRaisesRegex(ArtifactError, "revision_workspace_row_limit"):
            prepare_dataset_revision_workspace(oversized)
        existing = row("reserved")
        existing["metadata"]["reviewed_revision"] = {"role": "test"}
        with self.assertRaisesRegex(
            ArtifactError, "revision_workspace_reserved_provenance"
        ):
            prepare_dataset_revision_workspace(workspace_request(fixture([existing])))

    def test_existing_golden_output_alias_is_preserved(self):
        legacy = row("legacy")
        legacy["output"] = legacy.pop("expected")
        revision = prepare_dataset_revision(fixture([legacy]))
        saved = json.loads(revision["rows_jsonl"])
        self.assertEqual(saved["expected"], legacy["output"])
        self.assertIsNone(saved["output"])

    def test_source_inventory_and_normalized_rows_are_independently_pinned(self):
        before = fixture([row("second"), row("first")])
        result = prepare_dataset_revision(before)
        reordered = prepare_dataset_revision(fixture([row("first"), row("second")]))
        plan = result["plan"]
        manifest = json.loads(result["manifest_json"])
        self.assertEqual(plan["row_ids"], ["first", "second"])
        self.assertEqual(result["rows_jsonl"], reordered["rows_jsonl"])
        self.assertNotEqual(result["fingerprint"], reordered["fingerprint"])
        self.assertEqual(manifest["source"]["checksum"], before["source"]["sha256"])
        self.assertEqual(
            sha256(result["rows_jsonl"].encode()).hexdigest(), plan["rows_checksum"]
        )
        self.assertEqual(
            sha256(result["manifest_json"].encode()).hexdigest(),
            plan["manifest_checksum"],
        )
        self.assertIn('"value":1.0', result["rows_jsonl"])
        for entry, checksum in zip(
            result["rows_jsonl"].splitlines(), manifest["row_checksums"], strict=True
        ):
            fields = json.loads(entry)
            self.assertEqual(fields["metadata"].pop("row_checksum"), checksum)
            serialized = json.dumps(
                fields, sort_keys=True, ensure_ascii=False, separators=(",", ":")
            )
            self.assertEqual(sha256(serialized.encode()).hexdigest(), checksum)

    def test_unreviewed_rows_ambiguous_ids_and_changed_pins_are_rejected(self):
        unreviewed = row("single")
        unreviewed["metadata"]["provenance"] = "candidate"
        no_zone = row("single")
        no_zone["metadata"]["approved_at"] = "2026-11-21T00:00:00"
        implicit = row("single")
        del implicit["metadata"]["id"]
        for entries in (
            [unreviewed],
            [no_zone],
            [implicit],
            [{**row("first"), "id": "different"}],
            [row("same"), row("same")],
        ):
            with (
                self.subTest(entries=entries),
                self.assertRaisesRegex(
                    ArtifactError, "dataset_revision_review_or_row_validation_failed"
                ),
            ):
                prepare_dataset_revision(fixture(entries))
        valid = fixture([row("single")])
        altered = deepcopy(valid)
        altered["source"]["text"] += "\n"
        with self.assertRaisesRegex(
            ArtifactError, "dataset_revision_source_pin_mismatch"
        ):
            prepare_dataset_revision(altered)
        record = prepare_dataset_revision(valid)
        with self.assertRaisesRegex(
            ArtifactError, "dataset_revision_fingerprint_mismatch"
        ):
            verify_dataset_revision(
                {"request": valid, "record": record, "expected_fingerprint": "0" * 64}
            )
        with self.assertRaisesRegex(
            ArtifactError, "dataset_revision_record_replay_mismatch"
        ):
            verify_dataset_revision(
                {
                    "request": valid,
                    "record": {**record, "rows_jsonl": "changed"},
                    "expected_fingerprint": record["fingerprint"],
                }
            )
        with self.assertRaisesRegex(ArtifactError, "invalid_dataset_revision_options"):
            prepare_dataset_revision({**valid, "role": "real_world_snapshot"})

    def test_adaptation_pins_both_revisions_and_never_claims_upstream_parity(self):
        request = adaptation_fixture()
        record = prepare_benchmark_adaptation(request)
        self.assertEqual(record["comparability"], "non_comparable")
        self.assertEqual(record["parent"]["row_count"], 7)
        self.assertEqual(record["child"]["row_count"], 6)
        self.assertEqual(
            record["counts"], {entry["kind"]: 1 for entry in request["lineage"]}
        )
        proof = {
            "request": request,
            "record": record,
            "expected_fingerprint": record["fingerprint"],
        }
        self.assertEqual(
            verify_benchmark_adaptation(proof),
            {
                "verified": True,
                "scope": "reviewed_revision_lineage",
                "comparability": "non_comparable",
                "fingerprint": record["fingerprint"],
            },
        )
        forged = {**record, "comparability": "upstream_comparable"}
        with self.assertRaisesRegex(
            ArtifactError, "benchmark_adaptation_record_replay_mismatch"
        ):
            verify_benchmark_adaptation({**proof, "record": forged})
        with self.assertRaisesRegex(
            ArtifactError, "benchmark_adaptation_record_pin_mismatch"
        ):
            verify_benchmark_adaptation({**proof, "expected_fingerprint": "0" * 64})
        request["parent"]["expected_fingerprint"] = "0" * 64
        with self.assertRaisesRegex(
            ArtifactError, "benchmark_adaptation_revision_pin_mismatch"
        ):
            prepare_benchmark_adaptation(request)

    def test_adaptation_rejects_missing_duplicate_and_impossible_links(self):
        request = adaptation_fixture()
        for field, value, error in (
            ("parent_rows", ["missing"], "unknown_row"),
            ("parent_rows", ["keep", "keep"], "duplicate_row"),
            ("child_rows", [], "cardinality_mismatch"),
            ("kind", "transformed", "content_mismatch"),
        ):
            with self.subTest(field=field, value=value):
                edited = deepcopy(request)
                edited["lineage"][0][field] = value
                with self.assertRaisesRegex(
                    ArtifactError, "benchmark_adaptation_" + error
                ):
                    prepare_benchmark_adaptation(edited)
        unlinked = {**request, "lineage": request["lineage"][:-1]}
        with self.assertRaisesRegex(
            ArtifactError, "benchmark_adaptation_coverage_mismatch"
        ):
            prepare_benchmark_adaptation(unlinked)

    def test_adaptation_retained_check_preserves_numeric_types_and_grading_metadata(
        self,
    ):
        upstream = row("upstream")
        local = row("local")
        request = {
            **adaptation_fixture(),
            "parent": adaptation_revision([upstream], "original"),
            "lineage": [
                {
                    "kind": "retained",
                    "parent_rows": ["upstream"],
                    "child_rows": ["local"],
                }
            ],
        }
        for changed in (
            {**local, "input": {**local["input"], "value": 1}},
            {
                **local,
                "metadata": {**local["metadata"], "evaluator_names": ["changed"]},
            },
        ):
            request["child"] = adaptation_revision([changed], "adapted")
            with self.assertRaisesRegex(
                ArtifactError, "benchmark_adaptation_content_mismatch"
            ):
                prepare_benchmark_adaptation(request)

    def test_derivation_replays_a_split_merge_and_local_task(self):
        replay = derivation_proof(*derivation_fixture())
        receipt = replay_benchmark_derivation(replay)
        record = replay["proof"]["record"]
        self.assertTrue(receipt["verified"])
        self.assertEqual(receipt["scope"], "reviewed_revision_derivation")
        self.assertEqual(receipt["retained_rows"], 1)
        self.assertEqual(receipt["derived_rows"], 5)
        self.assertEqual(receipt["comparability"], "non_comparable")
        self.assertEqual(receipt["adaptation_fingerprint"], record["fingerprint"])
        self.assertEqual(
            receipt["child_rows_checksum"], record["child"]["rows_checksum"]
        )
        self.assertEqual(receipt["recipe_sha256"], record["transformation"]["sha256"])

        replay["recipe_text"] += "\n"
        with self.assertRaisesRegex(
            ArtifactError, "benchmark_derivation_recipe_pin_mismatch"
        ):
            replay_benchmark_derivation(replay)

    def test_derivation_rejects_incorrect_content_and_unproven_lineage(self):
        request, recipe = derivation_fixture()
        for change, error in (
            ({"literal": "West"}, "benchmark_derivation_payload_mismatch"),
            (
                {"ref": {"row_id": "keep", "path": ["input"]}},
                "benchmark_derivation_parent_outside_lineage",
            ),
            ({"literal": "South"}, "benchmark_derivation_unused_lineage_parent"),
        ):
            with self.subTest(error=error):
                edited = deepcopy(recipe)
                refs = edited["outputs"]["merged"]["fields"]["input"]["object"][
                    "regions"
                ]
                refs["array"][1] = change
                with self.assertRaisesRegex(ArtifactError, error):
                    replay_benchmark_derivation(derivation_proof(request, edited))

        edited = deepcopy(recipe)
        edited["outputs"]["local"]["fields"]["input"]["literal"]["value"] = 1
        with self.assertRaisesRegex(
            ArtifactError, "benchmark_derivation_payload_mismatch"
        ):
            replay_benchmark_derivation(derivation_proof(request, edited))

        del recipe["outputs"]["split-a"]
        with self.assertRaisesRegex(ArtifactError, "invalid_artifact_fields"):
            replay_benchmark_derivation(derivation_proof(request, recipe))

    def test_node_cli_and_http_return_identical_artifact_and_replay(self):
        source = fixture([row("fixture")])
        expected = prepare_dataset_revision(source)
        verification = {
            "request": source,
            "record": expected,
            "expected_fingerprint": expected["fingerprint"],
        }
        adaptation = adaptation_fixture()
        adapted = prepare_benchmark_adaptation(adaptation)
        adaptation_proof = {
            "request": adaptation,
            "record": adapted,
            "expected_fingerprint": adapted["fingerprint"],
        }
        derivation = derivation_proof(*derivation_fixture())
        operations = [
            (
                "dataset-revision-prepare",
                "/v1/datasets/revisions/prepare",
                source,
                expected,
            ),
            (
                "dataset-revision-verify",
                "/v1/datasets/revisions/verify",
                verification,
                verify_dataset_revision(verification),
            ),
            (
                "benchmark-adaptation-prepare",
                "/v1/benchmarks/adaptations/prepare",
                adaptation,
                adapted,
            ),
            (
                "benchmark-adaptation-verify",
                "/v1/benchmarks/adaptations/verify",
                adaptation_proof,
                verify_benchmark_adaptation(adaptation_proof),
            ),
            (
                "benchmark-derivation-replay",
                "/v1/benchmarks/adaptations/derivation/replay",
                derivation,
                replay_benchmark_derivation(derivation),
            ),
        ]
        workspace = {"verification": verification, "destination": DESTINATION}
        operations.append(
            (
                "dataset-revision-workspace",
                "/v1/datasets/revisions/workspace-draft",
                workspace,
                prepare_dataset_revision_workspace(workspace),
            )
        )
        env = {
            **os.environ,
            "PYTHONPATH": str(Path(ENGINE_MODULE).parents[1]),
            "OPEN_EVALS_PYTHON": sys.executable,
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        with make_server("127.0.0.1", 0, create_app(TOKEN)) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                for command, path, data, artifact in operations:
                    encoded = encode_artifact(data)
                    cli = subprocess.run(
                        [
                            "node",
                            str(CLI),
                            "engine",
                            command,
                            "-",
                        ],
                        input=encoded,
                        capture_output=True,
                        env=env,
                        check=True,
                        timeout=10,
                    )
                    self.assertEqual(cli.stdout, encode_artifact(artifact) + b"\n")
                    route = f"http://127.0.0.1:{server.server_port}{path}"
                    headers = {
                        "Authorization": f"Bearer {TOKEN}",
                        "Content-Type": "application/json",
                    }
                    with urlopen(
                        Request(route, data=encoded, headers=headers), timeout=8
                    ) as reply:
                        self.assertEqual(
                            (reply.status, reply.read()), (200, cli.stdout)
                        )
            finally:
                server.shutdown()
                thread.join(timeout=5)
