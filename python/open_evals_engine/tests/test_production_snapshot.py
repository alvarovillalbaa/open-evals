import json
import os
import shutil
import subprocess
import sys
import unittest
from contextlib import closing
from copy import deepcopy
from dataclasses import replace
from hashlib import sha256
from http.client import HTTPConnection
from pathlib import Path
from threading import Thread
from unittest.mock import patch
from wsgiref.simple_server import WSGIRequestHandler, make_server

from open_evals_engine import __file__ as ENGINE_MODULE
from open_evals_engine.artifacts import (
    ArtifactError,
    encode_artifact,
    execute_plan,
    read_matrix_case,
    verify_record,
)
from open_evals_engine.dataset_preparation import (
    REQUEST_SCHEMA as DATASET_PREPARATION_REQUEST_SCHEMA,
)
from open_evals_engine.dataset_preparation import prepare_dataset
from open_evals_engine.dataset_revision_artifact import (
    REQUEST_SCHEMA as DATASET_REVISION_REQUEST_SCHEMA,
)
from open_evals_engine.production_evidence import (
    MaterializedContentError,
    MaterializedMappingError,
    SourceMappingError,
    production_source_mapping,
    verify_production_materialization,
)
from open_evals_engine.production_reference import (
    prepare_production_reference,
    verify_production_reference,
)
from open_evals_engine.production_triage import prepare_production_triage
from open_evals_engine.production_snapshot import (
    CANDIDATES_SCHEMA,
    CANDIDATES_WITH_FAILURES_SCHEMA,
    PREFLIGHT_SCHEMA,
    SAMPLED_MANIFEST_SCHEMA,
    capture_production_sample,
    draw_production_sample,
    draw_production_sample_from_receipts,
    plan_production_sample,
    preflight_production_snapshot,
    run_production_snapshot,
    seal_production_failure_cohort,
    seal_production_snapshot,
    seal_sampled_production_snapshot,
    select_production_review_candidates,
    verify_production_snapshot,
)
from open_evals_engine.worker_api import create_app

PACKAGE = Path(__file__).resolve().parents[1]
TOKEN = "snapshot-test-only-not-a-real-credential"


class QuietHandler(WSGIRequestHandler):
    def log_message(self, *_args):
        pass


def fixture():
    plan = json.loads((PACKAGE / "examples/deterministic-plan.json").read_bytes())
    plan["dataset_kind"] = "real_world_snapshot"
    sources = [
        {"id": "receipt-b", "checksum": "a" * 64},
        {"id": "receipt-a", "checksum": "b" * 64},
    ]
    for source, row in zip(sources, plan["rows"], strict=True):
        row["metadata"] = {
            "source_invocation_id": source["id"],
            "source_invocation_checksum": source["checksum"],
            "fixture_value": 1.0,
        }
    draft = {
        "window_id": "reviewed-utc-day",
        "review_sha256": "f" * 64,
        "sources": sources,
        "rows": deepcopy(plan["rows"]),
    }
    for row in plan["rows"]:
        row["metadata"].update(row_checksum="materialized", dataset_role="snapshot")
    obtain = seal_production_snapshot(draft)
    command = {
        "plan": plan,
        "manifest": obtain,
        "expected_manifest_fingerprint": obtain["fingerprint"],
    }
    return draft, command


def sample_fixture(draft):
    population = [
        *draft["sources"],
        *(
            {
                "id": f"eligible-{index}",
                "checksum": sha256(str(index).encode()).hexdigest(),
            }
            for index in range(10)
        ),
    ]
    seed = "1" * 64
    policy = {
        "window_id": draft["window_id"],
        "population": population,
        "sample_size": 2,
        "seed_sha256": sha256(seed.encode("ascii")).hexdigest(),
    }
    plan = plan_production_sample(policy)
    draw_request = {
        "plan": plan,
        "population": population,
        "expected_plan_fingerprint": plan["fingerprint"],
        "seed": seed,
    }
    draw = draw_production_sample(draw_request)
    rows = deepcopy(draft["rows"])
    for source, row in zip(draw["sources"], rows, strict=True):
        row["metadata"].update(
            source_invocation_id=source["id"],
            source_invocation_checksum=source["checksum"],
        )
    seal_request = {
        "sample_request": draw_request,
        "expected_sample_fingerprint": draw["fingerprint"],
        "review_sha256": draft["review_sha256"],
        "rows": rows,
    }
    return policy, draw_request, draw, seal_request


def candidate_source(window, outcomes, *, threshold=90, histories=None, exchanges=None):
    _, command = fixture()
    plan = command["plan"]
    plan["evaluators"][0]["threshold"] = threshold
    case = plan["rows"][0]
    plan["rows"] = rows = []
    sources = []
    for index, outcome in enumerate(outcomes):
        identifier = f"{window}-source-{index}"
        checksum = sha256(identifier.encode()).hexdigest()
        sources.append({"id": identifier, "checksum": checksum})
        row = {
            **case,
            "row_id": f"case-{index:03}",
            "input": "Private fixture input",
            "output": "Exact match"
            if outcome in ("pass", "critical-fail")
            else "Different answer",
            "expected": "Exact match",
            "metadata": {
                "source_invocation_id": identifier,
                "source_invocation_checksum": checksum,
            },
        }
        if outcome == "error":
            del row["expected"]
        if outcome == "critical-fail":
            row["trace"] = [{"name": "send_message"}]
        if outcome == "out-of-scope":
            row["metadata"]["evaluator_names"] = ["read-only"]
        if histories is not None:
            row["history"] = histories[index]
        if exchanges is not None:
            row["input"], row["output"] = exchanges[index]
        rows.append(row)
    command["manifest"] = seal_production_snapshot(
        {
            "window_id": window,
            "review_sha256": "a" * 64,
            "sources": sources,
            "rows": rows,
        }
    )
    pin = command["manifest"]["fingerprint"]
    command["expected_manifest_fingerprint"] = pin
    record = run_production_snapshot(command)
    return {
        "record": record,
        "expected_manifest_fingerprint": pin,
        "expected_snapshot_fingerprint": record["fingerprint"],
    }


def failure_draft(eval_set="confirmation-quality"):
    return {
        "window_id": "failure-window",
        "review_sha256": "e" * 64,
        "eval_set": eval_set,
        "invocations": [
            {
                "source_id": "z-failure",
                "source_sha256": "d" * 64,
                "failure_class": "tool",
            },
            {
                "source_id": "a-failure",
                "source_sha256": "c" * 64,
                "failure_class": "model",
            },
        ],
    }


def pinned_failures(draft):
    cohort = seal_production_failure_cohort(draft)
    return {"cohort": cohort, "expected_failure_fingerprint": cohort["fingerprint"]}


def reviewed_reference_row(report, kind, index=0):
    candidate = report[kind][index]
    if kind == "execution_failures":
        archive = candidate["failure_cohort_fingerprint"]
        case_id = candidate["source_id"]
        digest = candidate["source_sha256"]
    else:
        archive = candidate["snapshot_fingerprint"]
        case_id = candidate["row_id"]
        digest = candidate["content_sha256"]
    return {
        "input": "Reviewed request",
        "expected": "Independently reviewed answer",
        "history": [{"role": "user", "content": "Earlier reviewed request"}],
        "metadata": {
            "id": f"{kind}-{index}",
            "provenance": "approved",
            "creator": "fixture-author",
            "reviewer": "fixture-reviewer",
            "approved_at": "2026-11-25T00:00:00Z",
            "source_reason": "Reviewed production fixture",
            "production_candidate": {
                "report_fingerprint": report["fingerprint"],
                "kind": kind,
                "archive_fingerprint": archive,
                "case_id": case_id,
                "case_sha256": digest,
            },
        },
    }


def reference_request(report, rows):
    text = "\n".join(json.dumps(row) for row in rows) + "\n"
    return {
        "candidate_report": report,
        "expected_candidate_fingerprint": report["fingerprint"],
        "revision_request": {
            "schema": DATASET_REVISION_REQUEST_SCHEMA,
            "dataset_key": "reviewed-reference",
            "role": "golden",
            "sensitivity": "internal",
            "prompt_package_checksum": "",
            "source": {
                "filename": "cases.jsonl",
                "text": text,
                "sha256": sha256(text.encode("utf-8")).hexdigest(),
                "ref": "reviews/cases.jsonl",
                "version": "fixture-review-1",
                "license": "fixture-only",
            },
        },
    }


class ProductionSnapshotTests(unittest.TestCase):
    def test_preflight_validates_both_manifest_versions_without_grading(self):
        draft, original = fixture()
        _, _, _, seal_request = sample_fixture(draft)
        sampled = seal_sampled_production_snapshot(seal_request)
        command = {
            "manifest": sampled,
            "expected_manifest_fingerprint": sampled["fingerprint"],
            "plan": {**original["plan"], "rows": seal_request["rows"]},
        }
        for request in (original, command):
            with self.subTest(schema=request["manifest"]["schema"]):
                run = run_production_snapshot(request)
                with patch(
                    "open_evals_engine.production_snapshot._execute_matrix"
                ) as grade:
                    checked = preflight_production_snapshot(request)
                    grade.assert_not_called()
                self.assertEqual(
                    checked,
                    {
                        "schema": PREFLIGHT_SCHEMA,
                        "verified": True,
                        "manifest_fingerprint": request[
                            "expected_manifest_fingerprint"
                        ],
                        "plan_fingerprint": sha256(
                            encode_artifact(run["run"]["plan"])
                        ).hexdigest(),
                        "row_count": 2,
                        "evaluator_count": len(request["plan"]["evaluators"]),
                    },
                )
        changed = deepcopy(command)
        changed["plan"]["rows"][0]["output"] = "Changed after review"
        with self.assertRaisesRegex(
            ArtifactError, "snapshot_reviewed_content_mismatch"
        ):
            preflight_production_snapshot(changed)
        with self.assertRaisesRegex(ArtifactError, "snapshot_manifest_pin_mismatch"):
            preflight_production_snapshot(
                {**command, "expected_manifest_fingerprint": "0" * 64}
            )

    def test_verify_materialization_checks_row_mapping_and_reviewed_content(self):
        draft, command = fixture()
        reviewed = [read_matrix_case(row) for row in draft["rows"]]
        materialized = [
            read_matrix_case(row) for row in reversed(command["plan"]["rows"])
        ]
        sources = draft["sources"]
        first, second = materialized
        pin = command["manifest"]["mapping_sha256"]

        def verify(rows, *, expected=pin, claimed=sources, **options):
            verify_production_materialization(
                reviewed,
                rows,
                claimed,
                expected_mapping_sha256=expected,
                **options,
            )

        verify(materialized)
        verify(
            [replace(first, metadata={**first.metadata, "fixture_value": 1}), second]
        )
        for rows, expected_error in (
            ([], SourceMappingError),
            ([first, first], SourceMappingError),
            (
                [
                    replace(first, metadata={**first.metadata, "row_id": "changed"}),
                    second,
                ],
                MaterializedMappingError,
            ),
            (
                [replace(first, context={"changed": True}), second],
                MaterializedContentError,
            ),
            (
                [
                    replace(
                        first, metadata={**first.metadata, "output_tools": ["changed"]}
                    ),
                    second,
                ],
                MaterializedContentError,
            ),
        ):
            with (
                self.subTest(error=expected_error, rows=rows),
                self.assertRaises(expected_error),
            ):
                verify(rows)
        with self.assertRaises(MaterializedMappingError):
            verify(materialized, expected="0" * 64)
        with self.assertRaises(SourceMappingError):
            verify(materialized, claimed=[])

        def legacy_checksum(value):
            data = json.dumps(value, sort_keys=True, separators=(",", ":"))
            return sha256(data.encode()).hexdigest()

        legacy_pin = legacy_checksum(production_source_mapping(reviewed, sources))
        verify(materialized, expected=legacy_pin, fingerprint=legacy_checksum)
        with self.assertRaises(MaterializedContentError):
            verify(
                [
                    replace(first, metadata={**first.metadata, "fixture_value": 1}),
                    second,
                ],
                expected=legacy_pin,
                fingerprint=legacy_checksum,
            )

    def test_ordered_population_matches_the_bounded_draw_and_seal(self):
        draft, _ = fixture()
        policy, request, draw, review = sample_fixture(draft)
        ordered = sorted(policy["population"], key=lambda receipt: receipt["id"])
        captured = capture_production_sample(
            lambda: iter(ordered),
            window_id=policy["window_id"],
            limit=policy["sample_size"],
            seed=request["seed"],
        )
        self.assertEqual(captured, (request["plan"], draw))
        replay = {key: value for key, value in request.items() if key != "population"}
        self.assertEqual(
            draw_production_sample_from_receipts(replay, iter(ordered)), draw
        )
        self.assertEqual(
            seal_sampled_production_snapshot(
                {**review, "sample_request": replay}, receipts=iter(ordered)
            ),
            seal_sampled_production_snapshot(review),
        )
        self.assertIsNone(
            capture_production_sample(
                lambda: iter(()),
                window_id="empty-window",
                limit=2,
                seed=request["seed"],
            )
        )

    def test_large_population_keeps_the_lowest_ranks_from_both_matching_passes(self):
        def receipts():
            for index in range(8193):
                identifier = f"receipt-{index:06}"
                yield {
                    "id": identifier,
                    "checksum": sha256(identifier.encode()).hexdigest(),
                }

        seed = "2" * 64
        plan, draw = capture_production_sample(
            receipts, window_id="busy-day", limit=100, seed=seed
        )
        self.assertEqual(plan["population_size"], 8193)
        population = list(receipts())
        self.assertEqual(
            plan["population_sha256"], sha256(encode_artifact(population)).hexdigest()
        )
        expected = sorted(
            population,
            key=lambda row: sha256(
                f"{plan['fingerprint']}:{seed}:{row['id']}".encode()
            ).hexdigest(),
        )[:100]
        self.assertEqual(draw["sources"], expected)

    def test_population_change_discards_the_second_pass(self):
        draft, _ = fixture()
        ordered = sorted(draft["sources"], key=lambda receipt: receipt["id"])
        changed = deepcopy(ordered)
        changed[-1]["checksum"] = "c" * 64
        for second in ([*changed], ordered[:-1]):
            with (
                self.subTest(second=second),
                self.assertRaisesRegex(
                    ArtifactError, "snapshot_sample_population_changed"
                ),
            ):
                passes = iter((ordered, second))
                capture_production_sample(
                    lambda: iter(next(passes)),
                    window_id="busy-day",
                    limit=2,
                    seed="2" * 64,
                )
        for invalid in (list(reversed(ordered)), [ordered[0], *ordered]):
            with (
                self.subTest(invalid=invalid),
                self.assertRaisesRegex(
                    ArtifactError, "snapshot_sample_population_not_ordered_unique"
                ),
            ):
                capture_production_sample(
                    lambda: iter(invalid),
                    window_id="busy-day",
                    limit=2,
                    seed="2" * 64,
                )

    def test_sealed_draw_is_order_independent_and_replays_in_the_snapshot(self):
        draft, command = fixture()
        policy, draw_request, draw, seal_request = sample_fixture(draft)
        reversed_population = list(reversed(policy["population"]))
        self.assertEqual(
            plan_production_sample({**policy, "population": reversed_population}),
            draw_request["plan"],
        )
        self.assertEqual(
            draw_production_sample({**draw_request, "population": reversed_population}),
            draw,
        )
        self.assertEqual(
            [source["id"] for source in draw["sources"]], ["eligible-0", "eligible-3"]
        )
        self.assertNotIn(draw_request["seed"].encode(), encode_artifact(draw))
        self.assertNotIn(b"population", encode_artifact(draw))
        manifest = seal_sampled_production_snapshot(seal_request)
        self.assertEqual(manifest["schema"], SAMPLED_MANIFEST_SCHEMA)
        self.assertEqual(manifest["sample_fingerprint"], draw["fingerprint"])
        self.assertEqual(
            {row["source_id"] for row in manifest["rows"]},
            {source["id"] for source in draw["sources"]},
        )
        command["plan"]["rows"] = seal_request["rows"]
        command["manifest"] = manifest
        command["expected_manifest_fingerprint"] = manifest["fingerprint"]
        record = run_production_snapshot(command)
        self.assertEqual(record["manifest"], manifest)
        self.assertEqual(
            verify_production_snapshot(
                {
                    "record": record,
                    "expected_manifest_fingerprint": manifest["fingerprint"],
                }
            )["fingerprint"],
            record["fingerprint"],
        )
        manifest["sample_fingerprint"] = "2" * 64
        with self.assertRaisesRegex(
            ArtifactError, "snapshot_reviewed_content_mismatch"
        ):
            run_production_snapshot(command)

    def test_draw_fails_closed_when_sources_plan_seed_or_review_are_substituted(self):
        draft, _ = fixture()
        policy, draw_request, draw, seal_request = sample_fixture(draft)
        with self.assertRaisesRegex(ArtifactError, "duplicate_snapshot_sample_receipt"):
            plan_production_sample(
                {
                    **policy,
                    "population": [*policy["population"], policy["population"][0]],
                }
            )
        for invalid_size in (False, 0, 13, 101):
            with self.subTest(sample_size=invalid_size):
                with self.assertRaisesRegex(
                    ArtifactError, "invalid_snapshot_sample_size"
                ):
                    plan_production_sample({**policy, "sample_size": invalid_size})
        changed_sources = deepcopy(policy["population"])
        changed_sources[-1]["checksum"] = "3" * 64
        changed_plan = plan_production_sample({**policy, "sample_size": 3})
        for substitution in ({"population": changed_sources}, {"plan": changed_plan}):
            with self.assertRaisesRegex(
                ArtifactError, "snapshot_sample_plan_pin_mismatch"
            ):
                draw_production_sample({**draw_request, **substitution})
        with self.assertRaisesRegex(ArtifactError, "snapshot_sample_seed_mismatch"):
            draw_production_sample({**draw_request, "seed": "2" * 64})
        with self.assertRaisesRegex(ArtifactError, "snapshot_sample_pin_mismatch"):
            seal_sampled_production_snapshot(
                {**seal_request, "expected_sample_fingerprint": "4" * 64}
            )
        not_drawn = next(
            row for row in policy["population"] if row not in draw["sources"]
        )
        seal_request["rows"][0]["metadata"].update(
            source_invocation_id=not_drawn["id"],
            source_invocation_checksum=not_drawn["checksum"],
        )
        with self.assertRaisesRegex(ArtifactError, "snapshot_sources_do_not_match"):
            seal_sampled_production_snapshot(seal_request)

    def test_triage_projects_only_multiturn_candidates_from_the_pinned_snapshot(self):
        source = candidate_source(
            "triage-fixture",
            ["pass", "fail"],
            histories=[
                [],
                [
                    {"role": "system", "content": "Private instructions"},
                    {"role": "user", "content": "Can you check my request?"},
                    {"role": "assistant", "content": "I can check that."},
                    {"role": "tool", "content": "Private tool evidence"},
                ],
            ],
        )
        report = select_production_review_candidates(
            {
                "snapshots": [source],
                "evaluator": "reference-match",
                "top_percent": 50,
                "bottom_percent": 50,
            }
        )
        request = {
            "candidate_report": report,
            "expected_candidate_fingerprint": report["fingerprint"],
            "snapshot": source,
            "binding": {"systemId": "triage", "bindingFingerprint": "5" * 64},
            "scope": "multi_turn",
        }
        plan = prepare_production_triage(request)
        self.assertEqual(plan["candidate_report_fingerprint"], report["fingerprint"])
        self.assertEqual(len(plan["cases"]), 1)
        case = plan["cases"][0]
        self.assertEqual(case["case_id"], "case-001")
        self.assertEqual(case["user_turn_count"], 2)
        self.assertEqual(case["content_sha256"], report["lowest"][0]["content_sha256"])
        self.assertEqual(
            case["messages"],
            [
                {"role": "user", "content": "Can you check my request?"},
                {"role": "assistant", "content": "I can check that."},
                {"role": "user", "content": "Private fixture input"},
                {"role": "assistant", "content": "Different answer"},
            ],
        )
        serialized = encode_artifact(plan)
        for withheld in (
            b"Private instructions",
            b"Private tool evidence",
            b"Exact match",
            b"score",
            b"source_invocation_id",
        ):
            self.assertNotIn(withheld, serialized)
        with self.assertRaisesRegex(
            ArtifactError, "snapshot_triage_case_outside_scope"
        ):
            prepare_production_triage({**request, "case_ids": ["case-000"]})
        with self.assertRaisesRegex(ArtifactError, "snapshot_triage_source_mismatch"):
            prepare_production_triage(
                {
                    **request,
                    "snapshot": {**source, "expected_snapshot_fingerprint": "4" * 64},
                }
            )

    def test_triage_projects_reviewed_blocks_and_skips_nontext_single_turns(self):
        source = candidate_source(
            "structured-triage",
            ["pass", "fail", "fail"],
            histories=[
                [],
                [{"role": "user", "content": [{"type": "image", "text": "hidden"}]}],
                [
                    {
                        "role": "user",
                        "content": [
                            {"type": "input_text", "text": "First question"},
                            {"type": "input_image", "image_url": "hidden-image"},
                            {"type": "text", "text": "One clarification"},
                        ],
                    },
                    {
                        "role": "assistant",
                        "content": [
                            {"type": "reasoning", "text": "hidden-reasoning"},
                            {"type": "output_text", "text": "Initial answer"},
                        ],
                    },
                    {
                        "role": "assistant",
                        "content": [{"type": "tool_use", "text": "hidden-tool-use"}],
                    },
                ],
            ],
            exchanges=[
                ({"attachment": "hidden-single-turn"}, "Exact match"),
                ("One visible question", "A reply"),
                (
                    [
                        {
                            "type": "text",
                            "text": "Follow-up",
                            "private_context": "hidden",
                        }
                    ],
                    [
                        {"type": "input_text", "text": "hidden-wrong-role"},
                        {"type": "output_text", "text": "Final answer"},
                    ],
                ),
            ],
        )
        report = select_production_review_candidates(
            {
                "snapshots": [source],
                "evaluator": "reference-match",
                "top_percent": 50,
                "bottom_percent": 50,
            }
        )
        request = {
            "candidate_report": report,
            "expected_candidate_fingerprint": report["fingerprint"],
            "snapshot": source,
            "binding": {"systemId": "triage", "bindingFingerprint": "5" * 64},
            "scope": "multi_turn",
        }
        plan = prepare_production_triage(request)
        self.assertEqual([case["case_id"] for case in plan["cases"]], ["case-002"])
        case = plan["cases"][0]
        self.assertEqual(case["user_turn_count"], 2)
        self.assertEqual(
            case["messages"],
            [
                {"role": "user", "content": "First question\nOne clarification"},
                {"role": "assistant", "content": "Initial answer"},
                {"role": "user", "content": "Follow-up"},
                {"role": "assistant", "content": "Final answer"},
            ],
        )
        self.assertNotIn(b"hidden", encode_artifact(plan))
        with self.assertRaisesRegex(
            ArtifactError, "snapshot_triage_case_outside_scope"
        ):
            prepare_production_triage({**request, "case_ids": ["case-001"]})
        with self.assertRaisesRegex(
            ArtifactError, "snapshot_triage_requires_reviewed_text"
        ):
            prepare_production_triage(
                {**request, "scope": "any", "case_ids": ["case-000"]}
            )

        self.assertEqual(plan["schema"], "open-evals-snapshot-triage-plan-v1")
        windowed_request = {
            **request,
            "scope": "any",
            "case_ids": ["case-002"],
            "message_windows": {"case-002": {"start": 0, "end": 2}},
        }
        windowed = prepare_production_triage(windowed_request)
        self.assertEqual(windowed["schema"], "open-evals-snapshot-triage-plan-v2")
        self.assertEqual(
            windowed["cases"],
            [
                {
                    **case,
                    "message_window": {"start": 0, "end": 2, "source_message_count": 4},
                    "user_turn_count": 1,
                    "messages": case["messages"][:2],
                }
            ],
        )
        self.assertEqual(prepare_production_triage(windowed_request), windowed)
        self.assertNotIn(b"Final answer", encode_artifact(windowed))
        tail = prepare_production_triage(
            {**windowed_request, "message_windows": {"case-002": {"start": 2, "end": 4}}}
        )
        self.assertNotEqual(tail["fingerprint"], windowed["fingerprint"])
        self.assertEqual(tail["cases"][0]["content_sha256"], case["content_sha256"])
        self.assertEqual(tail["cases"][0]["messages"], case["messages"][2:])
        with self.assertRaisesRegex(ArtifactError, "snapshot_triage_case_outside_scope"):
            prepare_production_triage({**windowed_request, "scope": "multi_turn"})
        for invalid in (
            {"start": True, "end": 2},
            {"start": -1, "end": 2},
            {"start": 0, "end": 5},
            {"start": 1, "end": 4},
            {"start": 0, "end": 3},
            {"start": 0, "end": 0},
            {"start": 0, "end": 1},
        ):
            with self.subTest(window=invalid), self.assertRaisesRegex(
                ArtifactError, "snapshot_triage_window_invalid"
            ):
                prepare_production_triage(
                    {**windowed_request, "message_windows": {"case-002": invalid}}
                )
        without_cases = dict(windowed_request)
        del without_cases["case_ids"]
        for invalid_request in (
            without_cases,
            {**windowed_request, "message_windows": {}},
            {**windowed_request, "case_ids": ["case-001", "case-002"]},
        ):
            with self.assertRaisesRegex(
                ArtifactError, "snapshot_triage_window_selection_mismatch"
            ):
                prepare_production_triage(invalid_request)

    def test_approved_reference_binds_all_four_candidate_sources(self):
        report = select_production_review_candidates(
            {
                "snapshots": [
                    candidate_source("reference-day", ["pass", "fail", "error"])
                ],
                "evaluator": "reference-match",
                "top_percent": 1,
                "bottom_percent": 1,
                "failure_cohorts": [pinned_failures(failure_draft())],
            }
        )
        groups = {"highest", "lowest", "unscored", "execution_failures"}
        request = reference_request(
            report, [reviewed_reference_row(report, kind) for kind in sorted(groups)]
        )
        result = prepare_production_reference(request)
        self.assertEqual(result["candidate_report_fingerprint"], report["fingerprint"])
        rows = [
            json.loads(line) for line in result["revision"]["rows_jsonl"].splitlines()
        ]
        self.assertEqual(
            {row["metadata"]["production_candidate"]["kind"] for row in rows}, groups
        )
        self.assertTrue(all(row["output"] is None for row in rows))
        self.assertTrue(
            all(row["expected"] == "Independently reviewed answer" for row in rows)
        )
        self.assertNotIn("Private fixture input", encode_artifact(result).decode())
        revision = result["revision"]
        dataset_request = {
            "schema": DATASET_PREPARATION_REQUEST_SCHEMA,
            "dataset": {"name": "reviewed-reference", "kind": "golden"},
            "source": {
                "format": "jsonl",
                "text": revision["rows_jsonl"],
                "sha256": revision["plan"]["rows_checksum"],
            },
            "target_scope": None,
            "include_golden_output": False,
        }
        inputs = prepare_dataset(dataset_request)
        self.assertTrue(all(row["expected"] is None for row in inputs["rows"]))
        self.assertTrue(all(row["history"] for row in inputs["rows"]))
        references = prepare_dataset({**dataset_request, "include_golden_output": True})
        plan = json.loads((PACKAGE / "examples/deterministic-plan.json").read_bytes())
        plan.update(dataset="reviewed-reference", dataset_kind="golden")
        plan["rows"] = [
            {**row, "output": "Independently reviewed answer"}
            for row in references["rows"]
        ]
        self.assertEqual(execute_plan(plan)["decision"], "pass")
        plan["rows"][0]["output"] = "wrong"
        self.assertNotEqual(execute_plan(plan)["decision"], "pass")
        verification = {
            "request": request,
            "record": result,
            "expected_fingerprint": result["fingerprint"],
        }
        replayed = verify_production_reference(verification)
        self.assertEqual(
            replayed["revision_fingerprint"], result["revision"]["fingerprint"]
        )
        changed = deepcopy(verification)
        changed["record"]["revision"]["rows_jsonl"] += "\n"
        with self.assertRaisesRegex(
            ArtifactError, "snapshot_reference_revision_replay_mismatch"
        ):
            verify_production_reference(changed)

    def test_reference_rejects_mismatched_source_or_unapproved_rows(self):
        report = select_production_review_candidates(
            {
                "snapshots": [candidate_source("reference-day", ["pass", "fail"])],
                "evaluator": "reference-match",
                "top_percent": 1,
                "bottom_percent": 1,
            }
        )
        authored = reviewed_reference_row(report, "lowest")
        for field, value in (
            ("kind", "highest"),
            ("case_id", "not-selected"),
            ("case_sha256", "0" * 64),
            ("archive_fingerprint", "0" * 64),
            ("report_fingerprint", "0" * 64),
        ):
            changed = deepcopy(authored)
            changed["metadata"]["production_candidate"][field] = value
            with (
                self.subTest(field=field),
                self.assertRaisesRegex(
                    ArtifactError, "snapshot_reference_candidate_mismatch"
                ),
            ):
                prepare_production_reference(reference_request(report, [changed]))
        altered_report = deepcopy(report)
        altered_report["lowest"][0]["content_sha256"] = "0" * 64
        with self.assertRaisesRegex(
            ArtifactError, "snapshot_reference_report_pin_mismatch"
        ):
            prepare_production_reference(reference_request(altered_report, [authored]))
        duplicate = deepcopy(authored)
        duplicate["metadata"]["id"] = "duplicate-source"
        with self.assertRaisesRegex(
            ArtifactError, "duplicate_snapshot_reference_candidate"
        ):
            prepare_production_reference(
                reference_request(report, [authored, duplicate])
            )
        captured = deepcopy(authored)
        captured["output"] = captured.pop("expected")
        draft = deepcopy(authored)
        draft["metadata"]["provenance"] = "candidate"
        for invalid in (captured, draft):
            with self.assertRaisesRegex(
                ArtifactError, "dataset_revision_review_or_row_validation_failed"
            ):
                prepare_production_reference(reference_request(report, [invalid]))

    def test_tail_candidates_use_verified_scores_and_keep_errors_separate(self):
        first = candidate_source(
            "day-1", ["critical-fail"] + ["pass"] * 3 + ["fail"] * 96
        )
        second = candidate_source("day-2", ["fail", "error", "out-of-scope"])
        request = {
            "snapshots": [first, second],
            "evaluator": "reference-match",
            "top_percent": 1,
            "bottom_percent": 1,
        }
        report = select_production_review_candidates(request)
        self.assertEqual(report["schema"], CANDIDATES_SCHEMA)
        self.assertEqual(report["scored_count"], 101)
        self.assertEqual(report["out_of_scope_count"], 1)
        self.assertEqual(
            [row["row_id"] for row in report["highest"]], ["case-001", "case-002"]
        )
        self.assertEqual([row["score"] for row in report["lowest"]], [0, 0])
        self.assertTrue(all(row["passed"] for row in report["highest"]))
        self.assertTrue(all(not row["passed"] for row in report["lowest"]))
        self.assertEqual(len(report["unscored"]), 1)
        self.assertEqual(report["unscored"][0]["row_id"], "case-001")
        self.assertEqual(report["unscored"][0]["reason"], "evaluator_error")
        raw = encode_artifact(report)
        self.assertNotIn(b"Private fixture input", raw)
        self.assertNotIn(b"day-1-source", raw)
        self.assertNotIn(b"Different answer", raw)
        self.assertEqual(
            report,
            select_production_review_candidates(
                {**request, "snapshots": [second, first]}
            ),
        )

    def test_candidates_cannot_merge_or_select_from_unpinned_evidence(self):
        source = candidate_source("day-1", ["pass"])
        request = {
            "snapshots": [source],
            "evaluator": "reference-match",
            "top_percent": 1,
            "bottom_percent": 5,
        }
        with self.assertRaisesRegex(ArtifactError, "candidate_record_pin_mismatch"):
            select_production_review_candidates(
                {
                    **request,
                    "snapshots": [
                        {**source, "expected_snapshot_fingerprint": "f" * 64}
                    ],
                }
            )
        with self.assertRaisesRegex(
            ArtifactError, "duplicate_snapshot_candidate_source"
        ):
            select_production_review_candidates(
                {**request, "snapshots": [source, source]}
            )
        overlapping = candidate_source("day-1", ["fail"])
        with self.assertRaisesRegex(
            ArtifactError, "duplicate_snapshot_candidate_invocation"
        ):
            select_production_review_candidates(
                {**request, "snapshots": [source, overlapping]}
            )
        incomparable = candidate_source("day-2", ["pass"], threshold=99)
        with self.assertRaisesRegex(ArtifactError, "candidate_instrument_mismatch"):
            select_production_review_candidates(
                {**request, "snapshots": [source, incomparable]}
            )
        altered = deepcopy(source)
        altered["record"]["run"]["gates"]["rows"]["rows"][0]["evaluator_decisions"][0][
            "score"
        ] = 0
        with self.assertRaisesRegex(ArtifactError, "snapshot_replay_mismatch"):
            select_production_review_candidates({**request, "snapshots": [altered]})
        with self.assertRaisesRegex(
            ArtifactError, "invalid_snapshot_candidate_percentages"
        ):
            select_production_review_candidates({**request, "bottom_percent": 100})

    def test_reviewed_execution_failures_join_candidate_report_without_scores(self):
        draft = failure_draft()
        sealed = pinned_failures(draft)
        draft["invocations"].reverse()
        self.assertEqual(sealed, pinned_failures(draft))
        request = {
            "snapshots": [candidate_source("day-1", ["pass", "fail", "error"])],
            "evaluator": "reference-match",
            "top_percent": 1,
            "bottom_percent": 1,
        }
        ranked = select_production_review_candidates(request)
        combined = select_production_review_candidates(
            {**request, "failure_cohorts": [sealed]}
        )
        self.assertEqual(combined["schema"], CANDIDATES_WITH_FAILURES_SCHEMA)
        self.assertEqual(combined["eval_set"], draft["eval_set"])
        for field in (
            "highest",
            "lowest",
            "unscored",
            "scored_count",
            "instrument_sha256",
        ):
            self.assertEqual(combined[field], ranked[field])
        self.assertEqual(
            combined["execution_failures"],
            [
                {
                    "failure_cohort_fingerprint": sealed[
                        "expected_failure_fingerprint"
                    ],
                    **item,
                }
                for item in draft["invocations"]
            ],
        )
        self.assertNotIn(b"Private fixture input", encode_artifact(combined))
        failed_only = select_production_review_candidates(
            {
                **request,
                "snapshots": [],
                "failure_cohorts": [sealed],
            }
        )
        self.assertIsNone(failed_only["instrument_sha256"])
        self.assertEqual(failed_only["scored_count"], 0)
        self.assertEqual(failed_only["highest"], [])
        self.assertEqual(
            failed_only["execution_failures"], combined["execution_failures"]
        )

    def test_failure_intake_rejects_resealed_sources_reused_ids_and_unreviewed_content(
        self,
    ):
        scored = candidate_source("day-1", ["pass"])
        draft = failure_draft()
        original = pinned_failures(draft)
        command = {
            "snapshots": [scored],
            "evaluator": "reference-match",
            "top_percent": 1,
            "bottom_percent": 1,
        }

        def select(*archives):
            return select_production_review_candidates(
                {**command, "failure_cohorts": list(archives)}
            )

        draft["invocations"][0]["failure_class"] = "data"
        forged = pinned_failures(draft)
        with self.assertRaisesRegex(ArtifactError, "failure_cohort_pin_mismatch"):
            select({**original, "cohort": forged["cohort"]})
        with self.assertRaisesRegex(
            ArtifactError, "duplicate_snapshot_candidate_failure_cohort"
        ):
            select(original, original)
        with self.assertRaisesRegex(ArtifactError, "failure_eval_set_mismatch"):
            select(pinned_failures(failure_draft("different-eval-set")))
        for key in ("source_id", "source_sha256"):
            duplicate = failure_draft()
            duplicate["invocations"][0][key] = scored["record"]["manifest"]["rows"][0][
                key
            ]
            with (
                self.subTest(key=key),
                self.assertRaisesRegex(
                    ArtifactError, "duplicate_snapshot_candidate_invocation"
                ),
            ):
                select(pinned_failures(duplicate))
        with self.assertRaisesRegex(
            ArtifactError, "duplicate_snapshot_candidate_invocation"
        ):
            select(original, forged)
        for fields in ({"raw_error": "private error"}, {"failure_class": "other"}):
            invalid = failure_draft()
            invalid["invocations"][0].update(fields)
            with self.subTest(fields=fields), self.assertRaises(ArtifactError):
                seal_production_failure_cohort(invalid)

    def test_replays_same_reviewed_cases_and_cannot_supply_release_evidence(self):
        draft, command = fixture()
        original = deepcopy(draft)
        sealed = seal_production_snapshot(draft)
        draft["rows"].reverse()
        draft["sources"].reverse()
        self.assertEqual(seal_production_snapshot(draft), sealed)
        self.assertNotIn("Arrival confirmed", json.dumps(sealed))
        record = run_production_snapshot(command)
        self.assertEqual(record["decision"], "pass")
        self.assertEqual(record["coverage"], "local_only_partial")
        self.assertFalse(record["promotion_eligible"])
        metadata = record["run"]["plan"]["rows"][0]["metadata"]
        self.assertNotIn("row_checksum", metadata)
        self.assertNotIn("dataset_role", metadata)
        self.assertEqual(original["rows"][0]["metadata"]["fixture_value"], 1.0)
        self.assertTrue(
            verify_production_snapshot(
                {
                    "record": record,
                    "expected_manifest_fingerprint": sealed["fingerprint"],
                }
            )["verified"]
        )
        with self.assertRaisesRegex(ArtifactError, "unsupported_dataset_kind"):
            execute_plan(command["plan"])
        with self.assertRaisesRegex(ArtifactError, "unsupported_dataset_kind"):
            verify_record(record["run"])
        with self.assertRaisesRegex(ArtifactError, "snapshot_replay_mismatch"):
            verify_production_snapshot(
                {
                    "record": {**record, "promotion_eligible": True},
                    "expected_manifest_fingerprint": sealed["fingerprint"],
                }
            )

    def test_rejects_changed_sources_reviewed_rows_and_context(self):
        draft, command = fixture()
        for kind in (
            "missing",
            "duplicate",
            "unrelated",
            "wrong_receipt",
            "missing_output",
        ):
            with self.subTest(kind=kind):
                altered = deepcopy(draft)
                rows = altered["rows"]
                if kind == "missing":
                    rows.pop()
                if kind == "duplicate":
                    rows[1]["metadata"] = rows[0]["metadata"]
                if kind == "unrelated":
                    rows[0]["metadata"]["source_invocation_id"] = "another-window"
                if kind == "wrong_receipt":
                    rows[0]["metadata"]["source_invocation_checksum"] = "0" * 64
                if kind == "missing_output":
                    rows[0]["output"] = None
                with self.assertRaisesRegex(
                    ArtifactError, "snapshot_sources_do_not_match"
                ):
                    seal_production_snapshot(altered)
        for key, changed in (
            ("input", "Another case"),
            ("output", "Changed after review"),
            ("expected", "A new answer"),
            ("history", [{"role": "user", "content": "Changed"}]),
            ("trace", [{"name": "send_message"}]),
            ("context", {"other": True}),
            ("metadata", {**draft["rows"][0]["metadata"], "fixture_value": 2}),
        ):
            with self.subTest(key=key):
                altered = deepcopy(command)
                altered["plan"]["rows"][0][key] = changed
                with self.assertRaisesRegex(
                    ArtifactError, "snapshot_reviewed_content_mismatch"
                ):
                    run_production_snapshot(altered)
        draft["rows"][0]["output"] = 0
        self.assertEqual(len(seal_production_snapshot(draft)["rows"]), 2)

    def test_rejects_resealed_manifest_substitution_and_unsupported_plans(self):
        draft, command = fixture()
        draft["rows"][0]["output"] = "Replaced"
        changed_manifest = seal_production_snapshot(draft)
        forged = deepcopy(command)
        forged["manifest"] = changed_manifest
        forged["plan"]["rows"][0]["output"] = "Replaced"
        with self.assertRaisesRegex(ArtifactError, "snapshot_manifest_pin_mismatch"):
            run_production_snapshot(forged)
        command["plan"]["schema"] = "open-evals-engine-batched-plan-v1"
        with self.assertRaisesRegex(ArtifactError, "snapshot_requires_complete_matrix"):
            run_production_snapshot(command)
        command["plan"]["schema"] = "open-evals-engine-plan-v1"
        command["plan"]["evaluators"][0]["metric_id"] = "llm-rubric"
        with self.assertRaisesRegex(ArtifactError, "metric_requires_external_runner"):
            run_production_snapshot(command)

    def test_cli_and_self_hosted_api_replay_failing_local_snapshot(self):
        draft, command = fixture()
        command["plan"]["evaluators"][1]["params"]["tool"] = "lookup_status"
        env = {
            "PATH": os.defpath,
            "PYTHONPATH": str(Path(ENGINE_MODULE).parents[1]),
            "PYTHONDONTWRITEBYTECODE": "1",
            "OPEN_EVALS_PYTHON": sys.executable,
        }
        node = shutil.which("node")
        executable = (
            [node, str(PACKAGE.parents[1] / "apps/cli/bin/open-evals.mjs"), "engine"]
            if node
            else [sys.executable, "-P", "-B", "-m", "open_evals_engine"]
        )

        def cli(operation, value):
            return subprocess.run(
                [*executable, "snapshot-" + operation, "-"],
                input=encode_artifact(value),
                capture_output=True,
                env=env,
                timeout=15,
            )

        sealed, checked, executed = (
            cli("seal", draft),
            cli("preflight", command),
            cli("run", command),
        )
        self.assertEqual(sealed.returncode, 0, sealed.stderr.decode())
        self.assertEqual(checked.returncode, 0, checked.stderr.decode())
        self.assertEqual(executed.returncode, 3, executed.stderr.decode())
        rejected = deepcopy(command)
        rejected["plan"]["rows"][0]["output"] = "Changed after review"
        invalid = cli("preflight", rejected)
        self.assertEqual(invalid.returncode, 2, invalid.stderr.decode())
        self.assertEqual(invalid.stdout, b"")
        verification = {
            "record": json.loads(executed.stdout),
            "expected_manifest_fingerprint": command["expected_manifest_fingerprint"],
        }
        local = cli("verify", verification)
        self.assertEqual(local.returncode, 0, local.stderr.decode())
        candidates = {
            "snapshots": [
                {
                    **verification,
                    "expected_snapshot_fingerprint": verification["record"][
                        "fingerprint"
                    ],
                }
            ],
            "evaluator": "read-only",
            "top_percent": 1,
            "bottom_percent": 50,
        }
        selected = cli("candidates", candidates)
        self.assertEqual(selected.returncode, 0, selected.stderr.decode())
        selection = json.loads(selected.stdout)
        self.assertEqual(selection["highest"], [])
        self.assertEqual(len(selection["lowest"]), 1)
        failures = failure_draft()
        sealed_failures = cli("failures-seal", failures)
        self.assertEqual(sealed_failures.returncode, 0, sealed_failures.stderr.decode())
        cohort = json.loads(sealed_failures.stdout)
        candidate_review = {
            **candidates,
            "failure_cohorts": [
                {
                    "cohort": cohort,
                    "expected_failure_fingerprint": cohort["fingerprint"],
                },
            ],
        }
        projected = cli("candidates", candidate_review)
        self.assertEqual(projected.returncode, 0, projected.stderr.decode())
        report = json.loads(projected.stdout)
        self.assertEqual(len(report["execution_failures"]), 2)
        reference = reference_request(
            report, [reviewed_reference_row(report, "execution_failures")]
        )
        prepared = cli("reference-prepare", reference)
        self.assertEqual(prepared.returncode, 0, prepared.stderr.decode())
        revision = json.loads(prepared.stdout)
        reference_verification = {
            "request": reference,
            "record": revision,
            "expected_fingerprint": revision["fingerprint"],
        }
        replayed = cli("reference-verify", reference_verification)
        self.assertEqual(replayed.returncode, 0, replayed.stderr.decode())
        workspace_request = {
            "verification": reference_verification,
            "destination": {
                "workspaceId": "fixture-workspace",
                "datasetId": "11111111-1111-4111-8111-111111111111",
                "versionId": "22222222-2222-4222-8222-222222222222",
                "version": 1,
                "expectedVersionId": None,
                "name": "Reviewed fixture",
            },
        }
        workspace = cli("reference-workspace", workspace_request)
        self.assertEqual(workspace.returncode, 0, workspace.stderr.decode())
        workspace_draft = json.loads(workspace.stdout)["draft"]
        projected_row = json.loads(workspace_draft["sourceText"])
        self.assertEqual(
            projected_row["metadata"]["production_candidate"]["reference_fingerprint"],
            revision["fingerprint"],
        )
        triage_request = {
            "candidate_report": report,
            "expected_candidate_fingerprint": report["fingerprint"],
            "snapshot": candidates["snapshots"][0],
            "binding": {"systemId": "triage", "bindingFingerprint": "5" * 64},
            "scope": "any",
        }
        triage_plan = cli("triage-plan", triage_request)
        self.assertEqual(triage_plan.returncode, 0, triage_plan.stderr.decode())
        case_id = json.loads(triage_plan.stdout)["cases"][0]["case_id"]
        windowed_request = {
            **triage_request,
            "case_ids": [case_id],
            "message_windows": {case_id: {"start": 0, "end": 2}},
        }
        windowed_plan = cli("triage-plan", windowed_request)
        self.assertEqual(windowed_plan.returncode, 0, windowed_plan.stderr.decode())
        sample_policy, sample_request, _, sampled_review = sample_fixture(draft)
        sample_operations = []
        for operation, request in (
            ("plan", sample_policy),
            ("draw", sample_request),
            ("seal", sampled_review),
        ):
            result = cli("sample-" + operation, request)
            self.assertEqual(result.returncode, 0, result.stderr.decode())
            sample_operations.append(("sample/" + operation, request, result.stdout))
        with patch.dict(os.environ, env):
            app = create_app(TOKEN)
        with make_server("127.0.0.1", 0, app, handler_class=QuietHandler) as server:
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                for route, value, expected in (
                    ("seal", draft, sealed.stdout),
                    ("preflight", command, checked.stdout),
                    ("run", command, executed.stdout),
                    ("verify", verification, local.stdout),
                    ("candidates", candidates, selected.stdout),
                    ("failures/seal", failures, sealed_failures.stdout),
                    ("candidates", candidate_review, projected.stdout),
                    ("reference/prepare", reference, prepared.stdout),
                    ("reference/verify", reference_verification, replayed.stdout),
                    ("reference/workspace", workspace_request, workspace.stdout),
                    ("triage/plan", triage_request, triage_plan.stdout),
                    ("triage/plan", windowed_request, windowed_plan.stdout),
                    *sample_operations,
                ):
                    connection = HTTPConnection(
                        "127.0.0.1", server.server_port, timeout=15
                    )
                    try:
                        connection.request(
                            "POST",
                            "/v1/snapshots/" + route,
                            encode_artifact(value),
                            {
                                "Content-Type": "application/json",
                                "Authorization": "Bearer " + TOKEN,
                            },
                        )
                        response = connection.getresponse()
                        self.assertEqual(
                            (response.status, response.read()), (200, expected), route
                        )
                    finally:
                        connection.close()
                for authorized, status, error in (
                    (False, 401, "engine_auth_required"),
                    (True, 422, "engine_artifact_invalid"),
                ):
                    headers = {"Content-Type": "application/json"}
                    if authorized:
                        headers["Authorization"] = "Bearer " + TOKEN
                    with closing(
                        HTTPConnection("127.0.0.1", server.server_port, timeout=15)
                    ) as connection:
                        connection.request(
                            "POST",
                            "/v1/snapshots/preflight",
                            encode_artifact(rejected),
                            headers,
                        )
                        response = connection.getresponse()
                        self.assertEqual(
                            (response.status, json.loads(response.read())),
                            (status, {"error": error}),
                        )
            finally:
                server.shutdown()
                thread.join(5)
