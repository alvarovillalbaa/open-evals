import hashlib
import unittest
from types import SimpleNamespace
from xml.etree import ElementTree

from open_evals_engine.candidate_materialization import (
    materialize_candidate,
    materialize_incumbent,
)


class CandidateMaterializationTests(unittest.TestCase):
    def target(self, kind, content, **fields):
        return SimpleNamespace(
            kind=kind,
            target_id="fixture-target",
            repository_content=content,
            source_version="revision-7",
            source_fingerprint="fixture-base",
            **fields,
        )

    def test_incumbent_and_reviewed_component_have_independent_rendered_checksums(self):
        target = self.target(
            "system_prompt_component",
            "Original policy.\nPreserve audit.",
            metadata={"component_name": "policy"},
        )
        baseline = materialize_incumbent(target)
        candidate = materialize_candidate(
            target,
            {"variables.policy": "  Revised recommendations.  "},
            candidate_id="reviewed",
            load_component=lambda: "Original policy.",
            render_prompt=lambda: target.repository_content + "\nCurrent context.",
        )
        override = candidate.to_candidate_override()
        self.assertEqual(baseline.rendered_content, target.repository_content)
        self.assertEqual(
            override["rendered_content"],
            "Revised recommendations.\nPreserve audit.\nCurrent context.",
        )
        self.assertEqual(
            override["checksum"],
            hashlib.sha256(override["rendered_content"].encode()).hexdigest(),
        )
        self.assertNotEqual(baseline.checksum, candidate.checksum)
        self.assertEqual(override["base_fingerprint"], baseline.base_fingerprint)
        self.assertEqual(
            override["component_patch"], {"policy": "Revised recommendations."}
        )
        with self.assertRaisesRegex(ValueError, "exactly once"):
            materialize_candidate(
                target,
                {"policy": "Replacement"},
                load_component=lambda: "Original policy.",
                render_prompt=lambda: "Original policy. Original policy.",
            )

    def test_description_edit_escapes_text_and_preserves_protected_fields(self):
        target = self.target(
            "agent_tool_description",
            "<tool><summary>Old</summary><guardrail>Fixed</guardrail></tool>",
            editable_fields=("summary",),
        )
        candidate = materialize_candidate(
            target,
            {"summary": "Review A & B <as evidence>"},
            validate_xml=ElementTree.fromstring,
        )
        self.assertEqual(
            candidate.rendered_content,
            "<tool><summary>Review A &amp; B &lt;as evidence&gt;</summary><guardrail>Fixed</guardrail></tool>",
        )
        with self.assertRaisesRegex(ValueError, "not editable"):
            materialize_candidate(
                target, {"guardrail": "Changed"}, validate_xml=ElementTree.fromstring
            )
