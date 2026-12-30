"""Verify reviewed preference bundles without training or provider calls."""

import json
import unittest
from copy import deepcopy
from hashlib import sha256
from unittest.mock import patch

from test_sft_data import row, split_source

from open_evals_engine.artifacts import ArtifactError, _fingerprint, encode_artifact
from open_evals_engine.dpo_data import REQUEST_SCHEMA, prepare_dpo_data, verify_dpo_data
from open_evals_engine.sft_data import REQUEST_SCHEMA as SFT_REQUEST_SCHEMA
from open_evals_engine.sft_data import prepare_sft_data


SYSTEM_PROMPT = "Reply in French."


def preference_sources(split, *rows, system_prompt=SYSTEM_PROMPT):
    return split_source(
        split,
        rows,
        role_prefix="preference",
        prompt_package_checksum=_fingerprint(system_prompt),
    )


def pair(row_id, group, prompt, chosen="Accordé", rejected="Refusé"):
    return row(row_id, group, prompt, {"chosen": chosen, "rejected": rejected})


def request_for(export_format="trl-conversational-v1", *, system_prompt=SYSTEM_PROMPT):
    return {
        "schema": REQUEST_SCHEMA,
        "format": export_format,
        "target_id": "support",
        "system_prompt": system_prompt,
        "minimum_rows": {"train": 2, "validation": 1, "holdout": 1},
        "splits": {
            "train": preference_sources(
                "train",
                pair("t2", "train", {"city": "Lyon"}, {"ok": True}, {"ok": False}),
                pair("t1", "train", "Café\nau lait"),
                system_prompt=system_prompt,
            ),
            "validation": preference_sources(
                "validation",
                pair("v", "validation", "Un thé"),
                system_prompt=system_prompt,
            ),
            "holdout": preference_sources(
                "holdout",
                pair(
                    "h",
                    "holdout",
                    "private prompt",
                    "private chosen",
                    "private rejected",
                ),
                system_prompt=system_prompt,
            ),
        },
    }


class DpoDataTests(unittest.TestCase):
    def test_formats_export_the_same_ordered_pairs_and_protect_holdout(self):
        messages = [
            {"role": "system", "content": "Reply in French."},
            {"role": "user", "content": "Café\nau lait"},
        ]
        chosen = [{"role": "assistant", "content": "Accordé"}]
        rejected = [{"role": "assistant", "content": "Refusé"}]
        records = []
        for output_format, expected in (
            (
                "trl-conversational-v1",
                {"prompt": messages, "chosen": chosen, "rejected": rejected},
            ),
            (
                "openai-dpo-v1",
                {
                    "input": {"messages": messages},
                    "preferred_output": chosen,
                    "non_preferred_output": rejected,
                },
            ),
        ):
            request = request_for(output_format)
            record = prepare_dpo_data(request)
            records.append(record)
            self.assertEqual(record, prepare_dpo_data(deepcopy(request)))
            self.assertEqual(record["format"], output_format)
            splits = record["splits"]
            train = splits["train"]["jsonl"]
            self.assertEqual(train.count("\n"), 2)
            self.assertEqual(
                sha256(train.encode()).hexdigest(), splits["train"]["sha256"]
            )
            first, second = [json.loads(line) for line in train.splitlines()]
            self.assertEqual(first, expected)
            selected = (
                "chosen" if output_format.startswith("trl") else "preferred_output"
            )
            self.assertEqual(second[selected][0]["content"], '{"ok":true}')
            self.assertEqual(
                splits["holdout"],
                {
                    "row_count": 1,
                    "revision_fingerprint": request["splits"]["holdout"][
                        "expected_fingerprint"
                    ],
                },
            )
            for value in ("private prompt", "private chosen", "private rejected"):
                self.assertNotIn(value, encode_artifact(record).decode())
            self.assertEqual(
                verify_dpo_data(
                    {
                        "request": request,
                        "record": record,
                        "expected_fingerprint": record["fingerprint"],
                    }
                ),
                {"verified": True, "fingerprint": record["fingerprint"]},
            )
        self.assertNotEqual(records[0]["fingerprint"], records[1]["fingerprint"])

    def test_training_roles_and_pins_keep_methods_and_splits_distinct(self):
        request = request_for()
        request["format"] = "unknown"
        with self.assertRaisesRegex(ArtifactError, "invalid_dpo_format"):
            prepare_dpo_data(request)
        request = request_for()
        request["splits"]["validation"] = split_source(
            "validation", [row("new", "validation", "New case", "Reference")]
        )
        with self.assertRaisesRegex(ArtifactError, "dpo_split_revision_role_mismatch"):
            prepare_dpo_data(request)
        request = request_for()
        request.pop("format")
        request["schema"] = SFT_REQUEST_SCHEMA
        with self.assertRaisesRegex(ArtifactError, "sft_split_revision_role_mismatch"):
            prepare_sft_data(request)
        request = request_for()
        request["splits"]["train"]["expected_fingerprint"] = "a" * 64
        with self.assertRaisesRegex(ArtifactError, "dpo_split_revision_pin_mismatch"):
            prepare_dpo_data(request)

    def test_requires_the_reviewed_system_prompt_or_explicitly_pinned_null(self):
        request = request_for()
        request["system_prompt"] = "Use an unreviewed rubric."
        with self.assertRaisesRegex(
            ArtifactError, "dpo_split_system_prompt_pin_mismatch"
        ):
            prepare_dpo_data(request)
        request["system_prompt"] = None
        with self.assertRaisesRegex(
            ArtifactError, "dpo_split_system_prompt_pin_mismatch"
        ):
            prepare_dpo_data(request)
        record = prepare_dpo_data(request_for(system_prompt=None))
        example = json.loads(record["splits"]["train"]["jsonl"].splitlines()[0])
        self.assertEqual(
            example["prompt"], [{"role": "user", "content": "Café\nau lait"}]
        )

    def test_rejects_bad_preferences_even_in_holdout(self):
        for change, error in (
            ({"expected": "unpaired"}, "dpo_invalid_preference_pair"),
            ({"expected": {"chosen": "A"}}, "dpo_invalid_preference_pair"),
            ({"expected": {"chosen": "A", "rejected": "A"}}, "dpo_identical_responses"),
            (
                {"expected": {"chosen": None, "rejected": "B"}},
                "dpo_input_and_reference_required",
            ),
            ({"context": "unreviewed context"}, "dpo_requires_single_turn_examples"),
            (
                {"history": [{"role": "user", "content": "Earlier"}]},
                "dpo_requires_single_turn_examples",
            ),
            (
                {"output": "observed"},
                "dataset_revision_review_or_row_validation_failed",
            ),
        ):
            with self.subTest(change=change):
                request = request_for()
                case = {**pair("h", "holdout", "Distinct holdout"), **change}
                request["splits"]["holdout"] = preference_sources("holdout", case)
                with self.assertRaisesRegex(ArtifactError, error):
                    prepare_dpo_data(request)

    def test_rejects_overlap_across_independently_pinned_splits(self):
        for case, error in (
            (pair("t1", "other", "Other"), "dpo_duplicate_row_id"),
            (pair("h", "train", "Other"), "dpo_source_group_crosses_splits"),
            (pair("h", "other", "Cafe\u0301    au lait"), "dpo_duplicate_input"),
        ):
            with self.subTest(error=error):
                request = request_for()
                request["splits"]["holdout"] = preference_sources("holdout", case)
                with self.assertRaisesRegex(ArtifactError, error):
                    prepare_dpo_data(request)

    def test_replay_rejects_swapped_labels_and_bounds_serialized_records(self):
        request = request_for()
        record = prepare_dpo_data(request)
        pin = record.pop("fingerprint")
        train = record["splits"]["train"]
        rows = [json.loads(line) for line in train["jsonl"].splitlines()]
        rows[0]["chosen"], rows[0]["rejected"] = rows[0]["rejected"], rows[0]["chosen"]
        raw = b"".join(encode_artifact(row) + b"\n" for row in rows)
        train.update(jsonl=raw.decode(), sha256=sha256(raw).hexdigest())
        record["fingerprint"] = _fingerprint(record)
        proof = {"request": request, "record": record, "expected_fingerprint": pin}
        with self.assertRaisesRegex(ArtifactError, "dpo_data_replay_mismatch"):
            verify_dpo_data(proof)
        proof["expected_fingerprint"] = record["fingerprint"]
        with self.assertRaisesRegex(ArtifactError, "dpo_data_pin_mismatch"):
            verify_dpo_data(proof)
        with patch("open_evals_engine.dpo_data._RECORD_LIMIT", 1024):
            with self.assertRaisesRegex(ArtifactError, "dpo_record_too_large"):
                prepare_dpo_data(request_for(system_prompt="x" * 512))
