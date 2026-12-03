"""Candidate selection replays published evidence and leaves review pending."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import unittest
from hashlib import sha256
from pathlib import Path
from threading import Thread
from unittest.mock import patch
from urllib.request import Request, urlopen
from wsgiref.simple_server import WSGIRequestHandler, make_server

from open_evals_engine.artifacts import (
    PLAN_BYTES,
    ArtifactError,
    encode_artifact,
    execute_plan,
)
from open_evals_engine.dataset_candidates import (
    RANKED_RECORD_SCHEMA,
    RANKED_REQUEST_SCHEMA,
    REQUEST_SCHEMA,
    build_dataset_candidate_artifact,
)
from open_evals_engine.dataset_revision_artifact import (
    CANDIDATE_REVIEW_SCHEMA,
    prepare_dataset_revision,
    prepare_dataset_revision_workspace,
    verify_dataset_revision,
)
from open_evals_engine.promptfoo import PLAN_SCHEMA as PROMPTFOO_PLAN_SCHEMA
from open_evals_engine.promptfoo import import_promptfoo
from open_evals_engine.worker_api import create_app

PACKAGE = Path(__file__).resolve().parents[1]
CLI = PACKAGE.parent.parent / "apps" / "cli" / "bin" / "open-evals.mjs"
TOKEN = "dataset-candidate-local-fixture-token"
REQUEST = {
    "schema": REQUEST_SCHEMA,
    "target_slug": "support/chat",
    "dataset_kind": "golden",
    "selection": "both",
    "min_score": 90,
    "limit": None,
}
MATRIX = {
    "schema": "open-evals-engine-plan-v1",
    "dataset": "case-fixtures",
    "dataset_kind": "synthetic_seed",
    "eval_set": "support",
    "threshold": 100,
    "evaluators": [
        {
            "name": "lookup",
            "metric_id": "trajectory_tool_used",
            "threshold": 100,
            "params": {"trace": "$trace", "tool": "lookup_status"},
        },
    ],
    "rows": [
        {"row_id": row_id, "input": row_id, "output": output, "trace": trace}
        for row_id, output, trace in [
            ("passed", "complete", [{"name": "lookup_status"}]),
            ("failed", "incorrect", [{"name": "wrong_tool"}]),
            ("empty", "", [{"name": "lookup_status"}]),
            ("inconclusive", "no evidence", [{"unrecognized": "missing name"}]),
        ]
    ],
}


def run_source(plan=MATRIX):
    record = execute_plan(plan)
    return {
        "kind": "run",
        "record": record,
        "expected_fingerprint": record["fingerprint"],
    }


def ranked_run_plan():
    cases = [(f"pass-{i:03}", "aaaaaaaaab", "lookup_status") for i in range(101)]
    cases += [
        ("top-z", "aaaaaaaaaa", "lookup_status"),
        ("top-a", "aaaaaaaaaa", "lookup_status"),
        ("loss-early", "aaaaabbbbb", "lookup_status"),
        ("loss-late", "bbbbbbbbbb", "lookup_status"),
        ("other-metric", "aaaaaaaaaa", "wrong_tool"),
        ("empty", "", "lookup_status"),
    ]
    return {
        **MATRIX,
        "evaluators": [
            {
                "name": "quality",
                "metric_id": "levenshtein_similarity",
                "threshold": 90,
            },
            *MATRIX["evaluators"],
        ],
        "rows": [
            {
                "row_id": row,
                "input": row,
                "output": output,
                "expected": "aaaaaaaaaa",
                "trace": [{"name": tool}],
            }
            for row, output, tool in cases
        ],
    }


def ranked_run_source():
    return run_source(ranked_run_plan())


def split_ranked_run():
    plan = ranked_run_plan()
    return [
        run_source({**plan, "rows": rows})
        for rows in (plan["rows"][:52], plan["rows"][52:])
    ]


def ranked_request(source, **overrides):
    return {
        **REQUEST,
        "schema": RANKED_REQUEST_SCHEMA,
        "source": source,
        "selection": "passed",
        "ranking": {"evaluator": "quality", "fraction_basis_points": 100},
        **overrides,
    }


def bugs_source(*cases):
    raw = "\n".join(json.dumps(row, ensure_ascii=False) for row in cases)
    return {
        "kind": "bugs",
        "format": "jsonl",
        "text": raw,
        "sha256": sha256(raw.encode()).hexdigest(),
    }


def promptfoo_source(mutate=lambda _: None, *, row_prefix=""):
    definitions = (
        ("pass", True, 0, "observed success", None),
        ("fail", False, 1, "observed failure", None),
        ("labeled", False, 1, "another failure", "reviewed answer"),
        ("unavailable", True, 2, "discard infrastructure output", None),
        ("empty", True, 0, "", None),
    )
    definitions = [(row_prefix + row_id, *values) for row_id, *values in definitions]
    records = []
    for row_id, passed, failure, output, expected in reversed(definitions):
        variables = {"row_id": row_id, "input": f"input-{row_id}"}
        if expected is not None:
            variables["expected"] = expected
        records.append(
            {
                "vars": {"row_id": row_id, "private_debug": "sensitive-unprojected"},
                "testCase": {"vars": variables},
                "provider": {"id": "fixture-provider"},
                "promptId": "fixture-prompt",
                "response": {
                    "output": output,
                    "metadata": {"opaque": "sensitive-unprojected"},
                },
                "failureReason": failure,
                "gradingResult": {
                    "componentResults": [
                        {
                            "assertion": {"type": "equals", "metric": "quality"},
                            "pass": passed,
                            "score": int(passed),
                            "reason": "sensitive-unprojected",
                        }
                    ]
                },
            }
        )
    mutate(records)
    export = {"results": {"version": 3, "results": records}}
    plan = {
        "schema": PROMPTFOO_PLAN_SCHEMA,
        "source_sha256": sha256(encode_artifact(export)).hexdigest(),
        "provider_id": "fixture-provider",
        "prompt_id": "fixture-prompt",
        "dataset": "promptfoo-fixture",
        "dataset_kind": "golden",
        "eval_set": "fixture",
        "threshold": 95,
        "evaluators": [
            {"name": "quality", "metric_id": "string_equals", "threshold": 95}
        ],
        "rows": [{"row_id": row[0], "evaluators": ["quality"]} for row in definitions],
    }
    report = import_promptfoo({"plan": plan, "export": export})
    return {
        "kind": "promptfoo",
        "report": report,
        "export": export,
        "expected_plan_fingerprint": report["plan_fingerprint"],
        "expected_fingerprint": report["fingerprint"],
    }


def review_request(candidate_request, rows):
    draft = build_dataset_candidate_artifact(candidate_request)
    return {
        "schema": CANDIDATE_REVIEW_SCHEMA,
        "candidate_request": candidate_request,
        "expected_candidate_fingerprint": draft["fingerprint"],
        "dataset_name": draft["results"][0]["dataset_name"],
        "dataset_key": "approved-support",
        "source": {
            "ref": "fixtures/approved-support.jsonl",
            "version": "fixtures:approved-support",
            "license": "fixture-only",
        },
        "prompt_package_checksum": "",
        "sensitivity": "internal",
        "approval": {
            "creator": "fixture-author",
            "reviewer": "fixture-reviewer",
            "approved_at": "2026-11-25T09:00:00+01:00",
        },
        "rows": rows,
    }


class DatasetCandidateTests(unittest.TestCase):
    def test_cohort_ranks_globally_and_approved_rows_keep_their_member_pin(self):
        members = split_ranked_run()
        source = {"kind": "cohort", "members": members}
        request = ranked_request(source)
        report = build_dataset_candidate_artifact(request)
        [group] = report["results"]
        self.assertEqual(group["candidate_count"], 103)
        self.assertEqual(report["selection"]["ranking"]["quota_before_limit"], 2)
        self.assertEqual(
            [row["metadata"]["row_id"] for row in group["rows"]], ["top-a", "top-z"]
        )
        self.assertEqual(
            report["source"]["member_fingerprints"],
            sorted(member["expected_fingerprint"] for member in members),
        )
        reversed_source = {**source, "members": members[::-1]}
        self.assertEqual(
            report,
            build_dataset_candidate_artifact({**request, "source": reversed_source}),
        )
        self.assertNotEqual(
            report["source"]["fingerprint"],
            build_dataset_candidate_artifact(ranked_request(members[1]))["source"][
                "fingerprint"
            ],
        )
        review = review_request(request, [{"row_id": "top-a"}])
        revision = prepare_dataset_revision(review)
        row = json.loads(revision["rows_jsonl"])
        self.assertEqual(
            row["metadata"]["source_run_fingerprint"],
            members[1]["expected_fingerprint"],
        )
        self.assertEqual(
            row["metadata"]["candidate_source"]["fingerprint"],
            report["source"]["fingerprint"],
        )
        self.assertEqual(
            prepare_dataset_revision(
                {**review, "candidate_request": {**request, "source": reversed_source}}
            ),
            revision,
        )

    def test_cohort_replays_separate_promptfoo_archives(self):
        left = promptfoo_source(row_prefix="a-")
        right = promptfoo_source(row_prefix="b-")
        report = build_dataset_candidate_artifact(
            ranked_request(
                {"kind": "cohort", "members": [right, left]},
                dataset_kind="adversarial",
                selection="failed",
            )
        )
        [group] = report["results"]
        self.assertEqual(group["candidate_count"], 4)
        [row] = group["rows"]
        self.assertEqual(row["metadata"]["row_id"], "a-fail")
        self.assertEqual(
            row["metadata"]["source_run_fingerprint"], left["expected_fingerprint"]
        )
        self.assertEqual(report["source"]["archive_kind"], "promptfoo")

    def test_cohort_rejects_unverifiable_members_and_conflicting_instruments(self):
        left, right = split_ranked_run()
        left_plan, right_plan = (member["record"]["plan"] for member in (left, right))
        overlapping = run_source(
            {
                **right_plan,
                "rows": [
                    {**right_plan["rows"][0], "row_id": left_plan["rows"][0]["row_id"]}
                ],
            }
        )
        incompatible = run_source({**right_plan, "threshold": 75})
        incomplete = run_source(
            {
                **right_plan,
                "schema": "open-evals-engine-batched-plan-v1",
                "stop_policy": {"batch_size": 2, "warmup_rows": 2, "max_tokens": 0},
            }
        )
        heterogeneous = run_source(
            {
                **right_plan,
                "rows": [
                    {
                        **right_plan["rows"][0],
                        "metadata": {"evaluator_names": ["quality"]},
                    },
                    *right_plan["rows"][1:],
                ],
            }
        )
        for members, code in (
            ([left], "candidate_cohort_size_outside_limits"),
            ([left] * 17, "candidate_cohort_size_outside_limits"),
            ([left, left], "candidate_cohort_duplicate_member"),
            ([left, promptfoo_source()], "candidate_cohort_requires_same_archive_kind"),
            ([left, overlapping], "candidate_cohort_overlapping_rows"),
            ([left, incompatible], "candidate_cohort_instrument_mismatch"),
            ([left, incomplete], "candidate_cohort_requires_complete_members"),
            ([left, heterogeneous], "candidate_cohort_heterogeneous_evaluator_scope"),
            (
                [left, {**right, "expected_fingerprint": "0" * 64}],
                "candidate_run_pin_mismatch",
            ),
        ):
            with self.subTest(code=code), self.assertRaisesRegex(ArtifactError, code):
                build_dataset_candidate_artifact(
                    ranked_request({"kind": "cohort", "members": members})
                )
        with self.assertRaisesRegex(
            ArtifactError, "candidate_cohort_requires_ranked_request"
        ):
            build_dataset_candidate_artifact(
                {**REQUEST, "source": {"kind": "cohort", "members": [left, right]}}
            )

    def test_ranked_tails_use_the_named_evaluator_and_require_review(self):
        request = ranked_request(ranked_run_source())
        draft = build_dataset_candidate_artifact(request)
        self.assertEqual(draft["schema"], RANKED_RECORD_SCHEMA)
        self.assertEqual(draft["status"], "candidate")
        self.assertEqual(
            draft["selection"]["ranking"],
            {
                "evaluator": "quality",
                "fraction_basis_points": 100,
                "order": "highest_score",
                "quota_before_limit": 2,
            },
        )
        [group] = draft["results"]
        self.assertEqual(group["candidate_count"], 103)
        self.assertEqual(
            [row["metadata"]["row_id"] for row in group["rows"]], ["top-a", "top-z"]
        )
        self.assertEqual(
            group["rows"][0]["metadata"]["candidate_ranking"],
            {
                "evaluator": "quality",
                "score": 100,
                "passed": True,
            },
        )
        limited = build_dataset_candidate_artifact({**request, "limit": 1})
        self.assertEqual(limited["results"][0]["rows"], group["rows"][:1])
        self.assertEqual(limited["selection"]["ranking"]["quota_before_limit"], 2)
        self.assertEqual(
            build_dataset_candidate_artifact({**request, "min_score": 95})["results"][
                0
            ]["candidate_count"],
            2,
        )
        reviewed = review_request(request, [{"row_id": "top-a"}])
        revision = prepare_dataset_revision(reviewed)
        row = json.loads(revision["rows_jsonl"])
        self.assertEqual(row["metadata"]["provenance"], "approved")
        self.assertEqual(
            row["metadata"]["candidate_source"]["draft_fingerprint"],
            draft["fingerprint"],
        )
        self.assertTrue(
            verify_dataset_revision(
                {
                    "request": reviewed,
                    "record": revision,
                    "expected_fingerprint": revision["fingerprint"],
                }
            )["verified"]
        )
        with self.assertRaisesRegex(ArtifactError, "candidate_review_unknown_row"):
            prepare_dataset_revision({**reviewed, "rows": [{"row_id": "pass-000"}]})

        adverse = build_dataset_candidate_artifact(
            {
                **request,
                "dataset_kind": "adversarial",
                "selection": "failed",
            }
        )
        self.assertEqual(adverse["selection"]["ranking"]["order"], "lowest_score")
        [group] = adverse["results"]
        self.assertEqual(group["candidate_count"], 2)
        [row] = group["rows"]
        self.assertEqual(row["metadata"]["row_id"], "loss-late")
        self.assertEqual((row["output"], row["expected"]), ("bbbbbbbbbb", "aaaaaaaaaa"))

    def test_ranked_requests_require_a_sealed_numeric_evaluator_and_compatible_role(
        self,
    ):
        def lower_grade(rows):
            passed = next(row for row in rows if row["vars"]["row_id"] == "pass")
            passed["gradingResult"]["componentResults"][0]["score"] = 0.99

        source = promptfoo_source(lower_grade)
        base = ranked_request(source)
        empty = build_dataset_candidate_artifact({**base, "min_score": 100})
        self.assertEqual(empty["results"][0]["row_count"], 0)
        self.assertEqual(empty["selection"]["ranking"]["quota_before_limit"], 0)
        for updates, code in (
            ({"selection": "both"}, "candidate_ranking_incompatible_selection"),
            (
                {"source": bugs_source({"input": "untested"})},
                "candidate_ranking_requires_scored_archive",
            ),
            (
                {"ranking": {"evaluator": "missing", "fraction_basis_points": 100}},
                "candidate_ranking_unknown_evaluator",
            ),
            (
                {"source": {**source, "expected_fingerprint": "0" * 64}},
                "candidate_run_pin_mismatch",
            ),
            (
                {"ranking": {"evaluator": "quality", "fraction_basis_points": True}},
                "candidate_ranking_fraction_outside_limits",
            ),
            (
                {"ranking": {"evaluator": "quality", "fraction_basis_points": 10_001}},
                "candidate_ranking_fraction_outside_limits",
            ),
        ):
            with self.subTest(code=code), self.assertRaisesRegex(ArtifactError, code):
                build_dataset_candidate_artifact({**base, **updates})

    def test_promptfoo_replays_before_drafting_in_manifest_order(self):
        source = promptfoo_source()
        golden = build_dataset_candidate_artifact({**REQUEST, "source": source})
        self.assertEqual(
            golden["source"],
            {"kind": "promptfoo", "fingerprint": source["expected_fingerprint"]},
        )
        passed, failed, labeled = golden["results"][0]["rows"]
        self.assertEqual(
            [row["metadata"]["id"] for row in (passed, failed, labeled)],
            ["pass", "fail", "labeled"],
        )
        self.assertEqual(passed["expected"], "observed success")
        self.assertNotIn("expected", failed)
        self.assertTrue(failed["metadata"]["requires_expected"])
        self.assertEqual(labeled["expected"], "reviewed answer")
        self.assertNotIn("sensitive-unprojected", json.dumps(golden))
        adversarial = build_dataset_candidate_artifact(
            {
                **REQUEST,
                "source": source,
                "selection": "failed",
                "dataset_kind": "adversarial",
            }
        )
        self.assertEqual(
            [row["output"] for row in adversarial["results"][0]["rows"]],
            ["observed failure", "another failure"],
        )

    def test_promptfoo_rejects_edited_archives_and_conflicting_case_variables(self):
        source = promptfoo_source()
        export = json.loads(json.dumps(source["export"]))
        export["results"]["results"][-1]["response"]["output"] = "edited"
        conflicting = promptfoo_source(
            lambda records: records[-1]["vars"].update(
                input="conflicting observed input"
            )
        )
        for invalid, code in (
            (
                {**source, "expected_fingerprint": "0" * 64},
                "candidate_run_pin_mismatch",
            ),
            (
                {**source, "expected_plan_fingerprint": "0" * 64},
                "promptfoo_expected_plan_mismatch",
            ),
            ({**source, "export": export}, "promptfoo_source_fingerprint_mismatch"),
            (conflicting, "candidate_promptfoo_case_conflict"),
        ):
            with self.subTest(code=code), self.assertRaisesRegex(ArtifactError, code):
                build_dataset_candidate_artifact({**REQUEST, "source": invalid})

    def test_replayed_run_uses_completed_gates_and_keeps_failed_reference_empty(self):
        source = run_source()
        report = build_dataset_candidate_artifact({**REQUEST, "source": source})
        self.assertEqual(
            report, build_dataset_candidate_artifact({**REQUEST, "source": source})
        )
        self.assertEqual(
            report["source"]["fingerprint"], source["expected_fingerprint"]
        )
        passed, failed = report["results"][0]["rows"]
        self.assertEqual(passed["expected"], "complete")
        self.assertTrue(failed["metadata"]["requires_expected"])
        self.assertNotIn("expected", failed)
        self.assertNotIn("output", failed)
        self.assertEqual(
            [row["metadata"]["provenance"] for row in (passed, failed)],
            ["candidate", "candidate"],
        )
        negative = build_dataset_candidate_artifact(
            {
                **REQUEST,
                "dataset_kind": "adversarial",
                "source": source,
                "selection": "failed",
            }
        )
        [row] = negative["results"][0]["rows"]
        self.assertEqual(row["output"], "incorrect")
        self.assertNotIn("expected", row)
        for changed, code in (
            (
                {**source, "expected_fingerprint": "0" * 64},
                "candidate_run_pin_mismatch",
            ),
            (
                {**source, "record": {**source["record"], "decision": "pass"}},
                "record_replay_mismatch",
            ),
        ):
            with self.subTest(error=code), self.assertRaisesRegex(ArtifactError, code):
                build_dataset_candidate_artifact({**REQUEST, "source": changed})

    def test_bug_drafts_preserve_authored_reference_and_deduplicate_before_review(self):
        bug = {
            "input": "consulta",
            "bug_id": "bug-1",
            "target_slug": "support/chat",
            "failed_output": "incorrecto",
            "expected": "pide un dato",
            "metadata": {"provenance": "approved"},
        }
        source = bugs_source(bug, bug, {**bug, "bug_id": "bug-2"})
        request = {
            **REQUEST,
            "dataset_kind": "adversarial",
            "source": source,
            "limit": 2,
        }
        [group] = build_dataset_candidate_artifact(request)["results"]
        self.assertEqual(
            (group["candidate_count"], group["row_count"], group["skipped_duplicates"]),
            (3, 1, 1),
        )
        [row] = group["rows"]
        self.assertEqual(
            (row["output"], row["expected"]), ("incorrecto", "pide un dato")
        )
        self.assertEqual(row["metadata"]["provenance"], "candidate")
        self.assertEqual(row["metadata"]["source_kind"], "bug_case")
        with self.assertRaisesRegex(ArtifactError, "bug_case_source_pin_mismatch"):
            build_dataset_candidate_artifact(
                {**request, "source": {**source, "text": source["text"] + " "}}
            )
        with self.assertRaisesRegex(ArtifactError, "bug_case_target_mismatch"):
            build_dataset_candidate_artifact({**request, "target_slug": "other"})

    def test_promptfoo_review_binds_selected_cases_and_exact_attachments(self):
        def add_case_context(records):
            variables = records[-2]["testCase"]["vars"]
            variables["history"] = [{"role": "user", "content": "Order status"}]
            variables["context"] = {"queue": "support", "value": 1.0}

        source = promptfoo_source(add_case_context)
        candidates = {**REQUEST, "source": source}
        request = review_request(
            candidates,
            [
                {"row_id": "labeled"},
                {"row_id": "fail", "expected": "approved reply"},
            ],
        )
        original = encode_artifact(candidates)
        record = prepare_dataset_revision(request)
        self.assertEqual(
            record,
            prepare_dataset_revision(
                {
                    **request,
                    "rows": request["rows"][::-1],
                }
            ),
        )
        self.assertEqual(encode_artifact(candidates), original)
        self.assertEqual(record["plan"]["row_ids"], ["fail", "labeled"])
        failed, labeled = map(json.loads, record["rows_jsonl"].splitlines())
        self.assertEqual(failed["input"], "input-fail")
        self.assertEqual(
            failed["history"], [{"role": "user", "content": "Order status"}]
        )
        self.assertEqual(failed["context"], {"queue": "support", "value": 1.0})
        self.assertIs(type(failed["context"]["value"]), float)
        self.assertEqual(failed["expected"], "approved reply")
        self.assertIsNone(failed["output"])
        self.assertEqual(labeled["expected"], "reviewed answer")
        self.assertEqual(failed["metadata"]["provenance"], "approved")
        self.assertEqual(failed["metadata"]["reviewer"], "fixture-reviewer")
        self.assertEqual(
            failed["metadata"]["candidate_source"],
            {
                "kind": "promptfoo",
                "fingerprint": source["expected_fingerprint"],
                "draft_fingerprint": request["expected_candidate_fingerprint"],
                "dataset_name": "promptfoo-fixture",
                "row_id": "fail",
                "aliases": {"id": "fail"},
            },
        )
        proof = {
            "request": request,
            "record": record,
            "expected_fingerprint": record["fingerprint"],
        }
        self.assertTrue(verify_dataset_revision(proof)["verified"])
        with self.assertRaisesRegex(
            ArtifactError, "dataset_revision_record_replay_mismatch"
        ):
            verify_dataset_revision(
                {
                    **proof,
                    "record": {**record, "rows_jsonl": record["rows_jsonl"] + "\n"},
                }
            )

    def test_candidate_review_rejects_unbound_or_incomplete_approvals(self):
        source = promptfoo_source()
        candidates = {**REQUEST, "source": source}
        request = review_request(
            candidates, [{"row_id": "fail", "expected": "approved"}]
        )
        edited_export = {
            "results": {
                **source["export"]["results"],
                "results": source["export"]["results"]["results"][:-1],
            }
        }
        for overrides, error in (
            (
                {"expected_candidate_fingerprint": "0" * 64},
                "candidate_review_draft_pin_mismatch",
            ),
            (
                {"candidate_request": {**candidates, "selection": "failed"}},
                "candidate_review_draft_pin_mismatch",
            ),
            (
                {
                    "candidate_request": {
                        **candidates,
                        "source": {**source, "export": edited_export},
                    }
                },
                "promptfoo_source_fingerprint_mismatch",
            ),
            ({"dataset_name": "different-group"}, "candidate_review_unknown_dataset"),
            ({"rows": []}, "candidate_review_rows_required"),
            ({"rows": [{"row_id": "missing"}]}, "candidate_review_unknown_row"),
            ({"rows": request["rows"] * 2}, "candidate_review_duplicate_row"),
            ({"rows": [{"row_id": "fail"}]}, "candidate_review_expected_required"),
            (
                {"rows": [{"row_id": "fail", "input": "replacement"}]},
                "invalid_artifact_fields",
            ),
            (
                {"approval": {**request["approval"], "reviewer": "  "}},
                "invalid_candidate_review_approval",
            ),
            (
                {
                    "approval": {
                        **request["approval"],
                        "approved_at": "2026-11-25T09:00:00",
                    }
                },
                "dataset_revision_review_or_row_validation_failed",
            ),
        ):
            with (
                self.subTest(error=error),
                self.assertRaisesRegex(ArtifactError, error),
            ):
                prepare_dataset_revision({**request, **overrides})

    def test_review_accepts_native_eval_and_authored_bugs(self):
        native = review_request(
            {**REQUEST, "source": run_source()}, [{"row_id": "passed"}]
        )
        result = prepare_dataset_revision(native)
        self.assertEqual(json.loads(result["rows_jsonl"])["expected"], "complete")
        bug = {
            "bug_id": "bug-1",
            "case_id": "source-case-1",
            "input": "consulta",
            "failed_output": "observed failure",
            "metadata": {"created_by": "unverified", "reviewed_by": "unverified"},
        }
        candidates = {
            **REQUEST,
            "dataset_kind": "adversarial",
            "source": bugs_source(bug),
        }
        request = review_request(candidates, [{"row_id": "bug-1"}])
        result = prepare_dataset_revision(request)
        self.assertEqual(result["plan"]["role"], "adversarial")
        row = json.loads(result["rows_jsonl"])
        self.assertEqual(row["output"], "observed failure")
        self.assertIsNone(row["expected"])
        self.assertNotIn("unverified", result["rows_jsonl"])
        self.assertEqual(
            row["metadata"]["candidate_source"]["aliases"]["case_id"], "source-case-1"
        )
        ambiguous = review_request(
            {
                **candidates,
                "source": bugs_source(bug, {**bug, "input": "another case"}),
            },
            request["rows"],
        )
        with self.assertRaisesRegex(ArtifactError, "candidate_review_ambiguous_row"):
            prepare_dataset_revision(ambiguous)

    def test_cli_and_authenticated_http_agree_for_drafts_and_review_replay(self):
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

        review = review_request(
            {
                **REQUEST,
                "source": promptfoo_source(
                    lambda rows: rows[-1]["vars"].update(padding="x" * PLAN_BYTES)
                ),
            },
            [{"row_id": "fail", "expected": "approved reply"}],
        )
        self.assertGreater(len(encode_artifact(review)), PLAN_BYTES)
        revision = prepare_dataset_revision(review)
        cases = [
            (
                "dataset-candidates",
                "candidates",
                {**REQUEST, "source": source},
                build_dataset_candidate_artifact({**REQUEST, "source": source}),
            )
            for source in (
                run_source(),
                bugs_source({"bug_id": "bug-1", "input": "consulta"}),
                promptfoo_source(),
            )
        ]
        proof = {
            "request": review,
            "record": revision,
            "expected_fingerprint": revision["fingerprint"],
        }
        cases.extend(
            [
                ("dataset-revision-prepare", "revisions/prepare", review, revision),
                (
                    "dataset-revision-verify",
                    "revisions/verify",
                    proof,
                    verify_dataset_revision(proof),
                ),
            ]
        )
        ranked = ranked_request(
            promptfoo_source(), dataset_kind="adversarial", selection="failed"
        )
        candidates = build_dataset_candidate_artifact(ranked)
        self.assertEqual(candidates["results"][0]["rows"][0]["metadata"]["id"], "fail")
        cases.append(("dataset-candidates", "candidates", ranked, candidates))
        pooled = ranked_request({"kind": "cohort", "members": split_ranked_run()})
        cases.append(
            (
                "dataset-candidates",
                "candidates",
                pooled,
                build_dataset_candidate_artifact(pooled),
            )
        )
        pooled_review = review_request(pooled, [{"row_id": "top-a"}])
        pooled_revision = prepare_dataset_revision(pooled_review)
        workspace = {
            "verification": {
                "request": pooled_review,
                "record": pooled_revision,
                "expected_fingerprint": pooled_revision["fingerprint"],
            },
            "destination": {
                "workspaceId": "candidate-fixture",
                "datasetId": "11111111-1111-4111-8111-111111111111",
                "versionId": "22222222-2222-4222-8222-222222222222",
                "version": 1,
                "expectedVersionId": None,
                "name": "Pooled golden candidate",
            },
        }
        cases.append(
            (
                "dataset-revision-workspace",
                "revisions/workspace-draft",
                workspace,
                prepare_dataset_revision_workspace(workspace),
            )
        )
        ranked_review = review_request(
            ranked, [{"row_id": "fail", "expected": "reviewed reply"}]
        )
        ranked_revision = prepare_dataset_revision(ranked_review)
        ranked_proof = {
            "request": ranked_review,
            "record": ranked_revision,
            "expected_fingerprint": ranked_revision["fingerprint"],
        }
        cases.append(
            (
                "dataset-revision-verify",
                "revisions/verify",
                ranked_proof,
                verify_dataset_revision(ranked_proof),
            )
        )
        with make_server("127.0.0.1", 0, app, handler_class=Handler) as server:
            root_url = f"http://127.0.0.1:{server.server_port}/v1/datasets"
            thread = Thread(target=server.serve_forever)
            thread.start()
            try:
                for command, path, payload, expected in cases:
                    raw = encode_artifact(payload)
                    cli = subprocess.run(
                        ["node", str(CLI), "engine", command, "-"],
                        input=raw,
                        capture_output=True,
                        timeout=8,
                        check=True,
                        env=environment,
                    )
                    with urlopen(
                        Request(
                            f"{root_url}/{path}",
                            data=raw,
                            headers={
                                "Content-Type": "application/json",
                                "Authorization": f"Bearer {TOKEN}",
                            },
                        ),
                        timeout=8,
                    ) as response:
                        self.assertEqual(response.status, 200)
                        self.assertEqual(response.read(), cli.stdout)
                    self.assertEqual(json.loads(cli.stdout), expected)
            finally:
                server.shutdown()
                thread.join()


if __name__ == "__main__":
    unittest.main()
