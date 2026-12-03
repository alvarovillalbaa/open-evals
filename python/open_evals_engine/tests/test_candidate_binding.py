import hashlib
import json
import unittest
from functools import partial
from types import SimpleNamespace

from open_evals_engine.candidate_binding import (
    CandidateOverrideError,
    bind_candidate_overrides,
    read_pinned_candidate_override,
    read_runtime_candidate_content,
    verify_candidate_materialization,
)
from open_evals_engine.candidate_materialization import materialize_candidate
from open_evals_engine.contracts import EvalCase


class CandidateBindingTests(unittest.TestCase):
    def setUp(self):
        target = SimpleNamespace(
            target_id="prompt-component",
            kind="system_prompt_component",
            source_version="fixture-v1",
            source_fingerprint="fixture-base",
            metadata={"component_name": "policy"},
            repository_content="Old policy.\nPreserved text.",
        )
        self.materialize = partial(
            materialize_candidate, target, load_component=lambda: "Old policy."
        )
        self.candidate = self.materialize(
            {"policy": "Revised policy."}, candidate_id="proposal-1"
        )
        self.override = self.candidate.to_candidate_override()

    def test_binding_uses_the_reservation_pin_and_preserves_original_row(self):
        rows = [EvalCase(input="Fixture", metadata={"row_id": "row-1"})]
        override = read_pinned_candidate_override(
            json.dumps(self.override), expected_checksum=self.candidate.checksum
        )
        (bound,) = bind_candidate_overrides(
            rows,
            configuration_checksum=self.candidate.checksum,
            prompt_override=override,
        )
        self.assertEqual(bound.input, rows[0].input)
        self.assertEqual(bound.metadata["row_id"], "row-1")
        self.assertEqual(bound.metadata["optimization_candidate_override"], override)
        self.assertEqual(rows[0].metadata, {"row_id": "row-1"})
        with self.assertRaisesRegex(CandidateOverrideError, "configuration pin"):
            read_pinned_candidate_override(
                json.dumps(override), expected_checksum="unexpected"
            )

    def test_recomputed_checksum_cannot_replace_component_materialization(self):
        exact = verify_candidate_materialization(
            self.override, materialize=self.materialize
        )
        self.assertEqual(exact, self.candidate)
        forged_text = "Unreviewed policy.\nPreserved text."
        forged = {
            **self.override,
            "rendered_content": forged_text,
            "checksum": hashlib.sha256(forged_text.encode()).hexdigest(),
        }
        self.assertEqual(read_runtime_candidate_content(forged), forged_text)
        with self.assertRaises(CandidateOverrideError) as error:
            verify_candidate_materialization(forged, materialize=self.materialize)
        self.assertEqual(error.exception.code, "materialization_mismatch")
