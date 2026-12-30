"""Exercise SFT export, split isolation, and independent replay."""

import json
import unittest
from copy import deepcopy
from hashlib import sha256
from unittest.mock import patch

from open_evals_engine.artifacts import ArtifactError, _fingerprint, encode_artifact
from open_evals_engine.dataset_revision_artifact import (
    REQUEST_SCHEMA as REVISION_REQUEST_SCHEMA,
)
from open_evals_engine.dataset_revision_artifact import prepare_dataset_revision
from open_evals_engine.sft_data import REQUEST_SCHEMA, prepare_sft_data, verify_sft_data


def row(row_id, group, prompt, reference):
    return {
        "input": prompt,
        "expected": reference,
        "metadata": {
            "row_id": row_id,
            "source_group": group,
            "provenance": "approved",
            "creator": "fixture-author",
            "reviewer": "fixture-reviewer",
            "approved_at": "2026-11-27T00:00:00Z",
            "source_reason": "synthetic test",
        },
    }


def split_source(split, rows, *, role_prefix="fine_tuning", prompt_package_checksum=""):
    raw = b"".join(encode_artifact(item) + b"\n" for item in rows)
    request = {
        "schema": REVISION_REQUEST_SCHEMA,
        "dataset_key": f"support-{split}",
        "role": f"{role_prefix}_{split}",
        "sensitivity": "synthetic",
        "prompt_package_checksum": prompt_package_checksum,
        "source": {
            "filename": "reviewed.jsonl",
            "text": raw.decode(),
            "sha256": sha256(raw).hexdigest(),
            "ref": f"fixtures/{split}.jsonl",
            "version": "fixture:1",
            "license": "fixture-only",
        },
    }
    return {
        "request": request,
        "expected_fingerprint": prepare_dataset_revision(request)["fingerprint"],
    }


def fixture():
    splits = {
        "train": [
            row("t2", "train-family", {"city": "Lyon", "day": 1}, {"ok": True}),
            row("t1", "train-family", "Un café\nau lait", "Oui."),
        ],
        "validation": [row("v", "validation-family", "Un thé", "Oui.")],
        "holdout": [row("h", "holdout-family", "Un jus", "private-control")],
    }
    return {
        "schema": REQUEST_SCHEMA,
        "target_id": "support",
        "system_prompt": "Reply in French.",
        "minimum_rows": {"train": 2, "validation": 1, "holdout": 1},
        "splits": {split: split_source(split, rows) for split, rows in splits.items()},
    }


class SftDataTests(unittest.TestCase):
    def test_exports_exact_training_bytes_and_pins_holdout(self):
        request = fixture()
        record = prepare_sft_data(request)
        self.assertEqual(record, prepare_sft_data(deepcopy(request)))
        splits = record["splits"]
        train = splits["train"]["jsonl"]
        self.assertEqual(sha256(train.encode()).hexdigest(), splits["train"]["sha256"])
        self.assertTrue(train.endswith("\n"))
        first, second = [json.loads(line) for line in train.splitlines()]
        self.assertEqual(
            first,
            {
                "messages": [
                    {"role": "system", "content": "Reply in French."},
                    {"role": "user", "content": "Un café\nau lait"},
                    {"role": "assistant", "content": "Oui."},
                ]
            },
        )
        self.assertEqual(second["messages"][1]["content"], '{"city":"Lyon","day":1}')
        self.assertEqual(second["messages"][2]["content"], '{"ok":true}')
        self.assertEqual(
            splits["holdout"],
            {
                "row_count": 1,
                "revision_fingerprint": request["splits"]["holdout"][
                    "expected_fingerprint"
                ],
            },
        )
        self.assertNotIn("private-control", encode_artifact(record).decode())
        self.assertEqual(
            verify_sft_data(
                {
                    "request": request,
                    "record": record,
                    "expected_fingerprint": record["fingerprint"],
                }
            ),
            {"verified": True, "fingerprint": record["fingerprint"]},
        )

    def test_rejects_overlap_even_with_new_revision_pins(self):
        for case, error in (
            (row("t1", "other", "Other", "Oui."), "sft_duplicate_row_id"),
            (
                row("h", "train-family", "Other", "Oui."),
                "sft_source_group_crosses_splits",
            ),
            (
                row("h", "other", "Un cafe\u0301   au lait", "Non."),
                "sft_duplicate_input",
            ),
        ):
            with self.subTest(error=error):
                request = fixture()
                request["splits"]["holdout"] = split_source("holdout", [case])
                with self.assertRaisesRegex(ArtifactError, error):
                    prepare_sft_data(request)

    def test_rejects_invalid_split_or_unreviewed_reference(self):
        request = fixture()
        request["minimum_rows"]["validation"] = 2
        with self.assertRaisesRegex(ArtifactError, "sft_split_below_minimum"):
            prepare_sft_data(request)
        request = fixture()
        request["splits"]["validation"]["expected_fingerprint"] = "f" * 64
        with self.assertRaisesRegex(ArtifactError, "sft_split_revision_pin_mismatch"):
            prepare_sft_data(request)
        request = fixture()
        request["splits"]["validation"] = request["splits"]["holdout"]
        with self.assertRaisesRegex(ArtifactError, "sft_split_revision_role_mismatch"):
            prepare_sft_data(request)
        case = row("h", "holdout-family", "Un jus", "reference")
        for change, error in (
            ({"expected": None}, "sft_input_and_reference_required"),
            (
                {"output": "captured"},
                "dataset_revision_review_or_row_validation_failed",
            ),
            ({"context": {"notes": "extra"}}, "sft_requires_single_turn_examples"),
            (
                {"history": [{"role": "user", "content": "Earlier"}]},
                "sft_requires_single_turn_examples",
            ),
        ):
            with self.subTest(change=change):
                request = fixture()
                request["splits"]["holdout"] = split_source(
                    "holdout", [{**case, **change}]
                )
                with self.assertRaisesRegex(ArtifactError, error):
                    prepare_sft_data(request)

    def test_replay_rejects_resigned_artifact_and_expansion_is_bounded(self):
        request = fixture()
        record = prepare_sft_data(request)
        pin = record.pop("fingerprint")
        train = record["splits"]["train"]
        train["jsonl"] = train["jsonl"].replace("Oui.", "Non.")
        train["sha256"] = sha256(train["jsonl"].encode()).hexdigest()
        record["fingerprint"] = _fingerprint(record)
        proof = {"request": request, "record": record, "expected_fingerprint": pin}
        with self.assertRaisesRegex(ArtifactError, "sft_data_replay_mismatch"):
            verify_sft_data(proof)
        proof["expected_fingerprint"] = record["fingerprint"]
        with self.assertRaisesRegex(ArtifactError, "sft_data_pin_mismatch"):
            verify_sft_data(proof)
        with patch("open_evals_engine.sft_data._RECORD_LIMIT", 1024):
            request["system_prompt"] = "x" * 512
            with self.assertRaisesRegex(ArtifactError, "sft_record_too_large"):
                prepare_sft_data(request)
