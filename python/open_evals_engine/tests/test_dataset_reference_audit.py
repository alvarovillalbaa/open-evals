import csv
import hashlib
import io
import json
import unittest

from open_evals_engine.artifacts import ArtifactError, _fingerprint
from open_evals_engine.dataset_reference_audit import (
    MAPPED_REPORT_SCHEMA,
    MAPPED_REQUEST_SCHEMA,
    REQUEST_SCHEMA,
    audit_dataset_references,
)


def source(text, source_format, **options):
    return {
        "format": source_format,
        "sha256": hashlib.sha256(text.encode()).hexdigest(),
        "text": text,
        **options,
    }


def jsonl(*rows):
    return source("".join(json.dumps(row) + "\n" for row in rows), "jsonl")


def request(baseline, candidate, rows):
    return {
        "schema": REQUEST_SCHEMA,
        "kind": "adversarial",
        "baseline": {"dataset_id": "archive", "version": "2", "source": baseline},
        "candidate": {"dataset_id": "current", "version": "3", "source": candidate},
        "row_ids": rows,
    }


def mapped_request(baseline, candidate, pairs):
    payload = request(baseline, candidate, [])
    del payload["row_ids"]
    mapping = {
        "review_ref": "approved-lineage-42",
        "row_links": [
            {"baseline_row_id": left, "candidate_row_id": right}
            for left, right in pairs
        ],
    }
    return {
        **payload,
        "schema": MAPPED_REQUEST_SCHEMA,
        "mapping": {**mapping, "sha256": _fingerprint(mapping)},
    }


class DatasetReferenceAuditTests(unittest.TestCase):
    def test_exact_parsed_case_survives_a_format_change_and_row_reorder(self):
        table = io.StringIO(newline="")
        writer = csv.writer(table, delimiter=";")
        writer.writerow(["Input", "Metadata"])
        writer.writerow(['{"query":"synthetic"}', '{"case_id":"a","label":"policy"}'])
        writer.writerow(['{"query":"second"}', '{"id":"b"}'])
        original = source(
            table.getvalue(), "csv", delimiter=";", json_columns=["input"]
        )
        successor = jsonl(
            {"id": "b", "input": {"query": "second"}},
            {
                "input": {"query": "synthetic"},
                "metadata": {"row_id": "a", "label": "policy"},
            },
        )
        report = audit_dataset_references(request(original, successor, ["a", "b"]))
        self.assertEqual(report["decision"], "pass")
        self.assertEqual(report["counts"], {"unchanged": 2, "changed": 0, "missing": 0})
        self.assertEqual([row["row_id"] for row in report["rows"]], ["a", "b"])
        self.assertNotIn("synthetic", json.dumps(report))
        self.assertNotEqual(
            report["baseline"]["source"]["sha256"],
            report["candidate"]["source"]["sha256"],
        )

    def test_changed_evidence_and_unmapped_rows_fail_the_gate(self):
        original = jsonl(
            {"id": "a", "input": "request", "expected": 1},
            {"id": "b", "input": "missing"},
        )
        successor = jsonl(
            {"id": "a", "input": "request", "expected": 1.0},
            {"id": "different", "input": "missing"},
        )
        report = audit_dataset_references(request(original, successor, ["b", "a"]))
        self.assertEqual(report["decision"], "fail")
        self.assertEqual(
            [row["status"] for row in report["rows"]], ["missing", "changed"]
        )
        self.assertIsNone(report["rows"][0]["candidate_row_sha256"])
        self.assertNotEqual(
            report["rows"][1]["baseline_row_sha256"],
            report["rows"][1]["candidate_row_sha256"],
        )

    def test_rejects_repaired_duplicate_and_conflicting_authored_ids(self):
        original = jsonl({"id": "a", "input": "first"})
        invalid = (
            (
                jsonl({"input": "first"}),
                "dataset_reference_requires_unambiguous_authored_id",
            ),
            (
                jsonl({"id": "a", "input": "first", "metadata": {"case_id": "other"}}),
                "dataset_reference_requires_unambiguous_authored_id",
            ),
            (
                jsonl({"id": "a", "input": "first"}, {"id": "a", "input": "second"}),
                "duplicate_dataset_reference_source_row",
            ),
        )
        for candidate, code in invalid:
            with self.subTest(code=code), self.assertRaisesRegex(ArtifactError, code):
                audit_dataset_references(request(original, candidate, ["a"]))

    def test_wrong_bytes_and_invalid_reference_selection_are_input_errors(self):
        original = jsonl({"id": "a", "input": "first"})
        tampered = {**original, "text": original["text"] + "\n"}
        cases = (
            (tampered, ["a"], "dataset_source_pin_mismatch"),
            (original, ["a", "a"], "duplicate_dataset_reference_audit_selection"),
            (original, ["unknown"], "dataset_reference_missing_from_baseline"),
        )
        for candidate, ids, code in cases:
            with self.subTest(code=code), self.assertRaisesRegex(ArtifactError, code):
                audit_dataset_references(request(original, candidate, ids))

    def test_explicit_renames_pass_when_pinned_content_survives(self):
        baseline = source(
            'Input,Metadata\n"original text","{""row_id"":""legacy""}"\n', "csv"
        )
        candidate = jsonl({"id": "current", "input": "original text"})
        payload = mapped_request(baseline, candidate, [("legacy", "current")])
        report = audit_dataset_references(payload)
        self.assertEqual(report["schema"], MAPPED_REPORT_SCHEMA)
        self.assertEqual(report["decision"], "pass")
        self.assertEqual(
            report["mapping"],
            {
                "review_ref": payload["mapping"]["review_ref"],
                "sha256": payload["mapping"]["sha256"],
            },
        )
        (row,) = report["rows"]
        self.assertEqual(row["baseline_row_id"], "legacy")
        self.assertEqual(row["candidate_row_id"], "current")
        self.assertEqual(row["baseline_row_sha256"], row["candidate_row_sha256"])
        self.assertNotIn("original text", json.dumps(report))
        self.assertEqual(report, audit_dataset_references(payload))
        self.assertEqual(
            audit_dataset_references(request(baseline, candidate, ["legacy"]))[
                "decision"
            ],
            "fail",
        )

    def test_mapped_audit_reports_wrong_content_and_never_uses_an_alternative_id(self):
        baseline = jsonl({"id": "a", "input": "first"}, {"id": "b", "input": "second"})
        candidate = jsonl(
            {"id": "x", "input": "changed"},
            {"id": "a", "input": "first"},
            {"id": "b", "input": "second"},
            {"id": "y", "input": "second"},
        )
        report = audit_dataset_references(
            mapped_request(baseline, candidate, [("b", "omitted"), ("a", "x")])
        )
        self.assertEqual(report["decision"], "fail")
        self.assertEqual(report["counts"], {"unchanged": 0, "changed": 1, "missing": 1})
        self.assertEqual(
            [(row["candidate_row_id"], row["status"]) for row in report["rows"]],
            [("omitted", "missing"), ("x", "changed")],
        )

    def test_pinned_mapping_is_one_to_one_and_rejects_rebinding(self):
        source_rows = jsonl(
            {"id": "a", "input": "first"}, {"id": "b", "input": "second"}
        )
        for pairs in ([("a", "a"), ("a", "b")], [("a", "b"), ("b", "b")]):
            with (
                self.subTest(pairs=pairs),
                self.assertRaisesRegex(
                    ArtifactError, "duplicate_dataset_reference_audit_selection"
                ),
            ):
                audit_dataset_references(
                    mapped_request(source_rows, source_rows, pairs)
                )
        payload = mapped_request(source_rows, source_rows, [("a", "a"), ("b", "b")])
        payload["mapping"]["row_links"].reverse()
        with self.assertRaisesRegex(
            ArtifactError, "dataset_reference_mapping_pin_mismatch"
        ):
            audit_dataset_references(payload)
        payload = mapped_request(source_rows, source_rows, [("a", "a")])
        payload["mapping"]["review_ref"] = "unrelated-review"
        with self.assertRaisesRegex(
            ArtifactError, "dataset_reference_mapping_pin_mismatch"
        ):
            audit_dataset_references(payload)


if __name__ == "__main__":
    unittest.main()
