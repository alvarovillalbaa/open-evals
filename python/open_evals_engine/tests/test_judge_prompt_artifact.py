"""Prove scoped rubric compilation, receipts, and replay through CLI and API."""

from __future__ import annotations

import os
import subprocess
import sys
import threading
import unittest
from pathlib import Path
from urllib.request import Request, urlopen
from wsgiref.simple_server import make_server

from open_evals_engine.artifacts import ArtifactError, _fingerprint, encode_artifact
from open_evals_engine.evidence import DEFAULT_JUDGE_VIEW, JudgeViewPolicy
from open_evals_engine.judge_capture import (
    JUDGE_EVIDENCE_HEADER,
    capture_judge_case,
    compile_judge_capture,
)
from open_evals_engine.judge_prompt_artifact import (
    CASE_REQUEST_SCHEMA,
    REQUEST_SCHEMA,
    compile_judge,
    prepare_judge_case,
    verify_compiled_judge,
    verify_judge_case,
)
from open_evals_engine.worker_api import create_app

PACKAGE = Path(__file__).resolve().parents[1]
CLI = PACKAGE.parent.parent / "apps/cli/bin/open-evals.mjs"
TOKEN = "judge-compile-local-fixture-token"


def fixture() -> dict:
    return {
        "schema": REQUEST_SCHEMA,
        "judge_id": "clarity",
        "template": "Compare the answer to the request. {{ block.criterion }}",
        "blocks": {
            "criterion": "Check that the requested action is clear.",
            "score_rubric": "0 invalid, 40 bad, 60 medium bad, 75 neutral, 85 medium good, 90 good, 100 perfect. Return only the numeric score.",
        },
        "judge_view": {"profile": "rubric_only"},
        "score_mode": "numeric",
    }


def case_request(compile_request: dict) -> dict:
    return {
        "schema": CASE_REQUEST_SCHEMA,
        "judge": {
            "request": compile_request,
            "expected_fingerprint": compile_judge(compile_request)["fingerprint"],
        },
        "case": {
            "row_id": "case-1",
            "input": "Approve the change?",
            "output": "Ask first. {{ expected }}",
            "expected": {"decision": "ask"},
            "trace": [{"name": "request_approval"}],
            "context": "private context",
            "history": [{"content": "private history"}],
            "metadata": {"secret": "private metadata"},
        },
    }


class JudgePromptArtifactTests(unittest.TestCase):
    def test_compile_scope_and_source_pins_and_replay(self):
        request = fixture()
        result = compile_judge(request)
        system, evidence = result["messages"]
        self.assertIn("Check that the requested action is clear.", system["content"])
        self.assertIn("100 perfect", system["content"])
        self.assertIn("{{ input }}", evidence["content"])
        self.assertIn("{{ output }}", evidence["content"])
        self.assertNotIn("{{ expected }}", evidence["content"])
        self.assertEqual(result["granted_paths"], ["subject.input", "subject.output"])
        unused = compile_judge(
            {**request, "blocks": {**request["blocks"], "unused": "discarded"}}
        )
        self.assertEqual(
            unused["instrument_fingerprint"], result["instrument_fingerprint"]
        )
        self.assertNotEqual(unused["fingerprint"], result["fingerprint"])
        verified = verify_compiled_judge(
            {"request": request, "expected_fingerprint": result["fingerprint"]}
        )
        self.assertEqual(verified["fingerprint"], result["fingerprint"])
        with self.assertRaisesRegex(
            ArtifactError, "judge_compile_fingerprint_mismatch"
        ):
            verify_compiled_judge(
                {"request": request, "expected_fingerprint": unused["fingerprint"]}
            )

    def test_unsupported_or_ungranted_template_references_fail_before_dispatch(self):
        request = fixture()
        for reference in (
            "{{ expected }}",
            "{{ expected.answer }}",
            "{{ expected | dump }}",
            "{% if expected %}draft{% endif %}",
        ):
            with (
                self.subTest(reference=reference),
                self.assertRaisesRegex(
                    ArtifactError, "judge_template_outside_evidence_scope"
                ),
            ):
                compile_judge(
                    {**request, "blocks": {**request["blocks"], "criterion": reference}}
                )
        with self.assertRaisesRegex(ArtifactError, "invalid_judge_template"):
            compile_judge({**request, "blocks": {}})
        with self.assertRaisesRegex(ArtifactError, "incomplete_judge_score_contract"):
            compile_judge({**request, "score_mode": "structured"})
        with self.assertRaisesRegex(ArtifactError, "invalid_judge_template"):
            compile_judge(
                {
                    **request,
                    "template": "{{ block.criterion }}" * 40,
                    "blocks": {"criterion": "z" * 40_000},
                    "score_mode": None,
                }
            )
        wide = compile_judge(
            {
                **request,
                "template": "Review {{ expected }}",
                "judge_view": {"profile": "reference_aware"},
                "score_mode": None,
            }
        )
        self.assertIn("reference.expected", wide["granted_paths"])

    def test_compiled_prompt_produces_a_pinned_promptfoo_case_receipt(self):
        compiled = compile_judge(fixture())
        template = "\n\n".join(
            f"{message['role'].upper()}:\n{message['content']}"
            for message in compiled["messages"]
        )
        binding = compile_judge_capture(
            {"type": "llm-rubric", "value": template},
            DEFAULT_JUDGE_VIEW,
            provider_fingerprint="1" * 64,
            promptfoo_version="fixture",
        )
        self.assertIsNotNone(binding)
        context = {
            "prompt": {"raw": "fixture prompt", "label": "llm-rubric"},
            "vars": {
                "rubric": template.replace("{{ input }}", "question").replace(
                    "{{ output }}", "answer"
                ),
                "output": "answer",
            },
        }
        first = capture_judge_case("fixture prompt", context, binding)
        self.assertEqual(first["instrument_sha256"], binding["instrument_sha256"])
        context["vars"]["output"] = "changed"
        second = capture_judge_case("fixture prompt", context, binding)
        self.assertNotEqual(first["sha256"], second["sha256"])
        self.assertIsNone(capture_judge_case("changed prompt", context, binding))

    def test_judge_case_rendering_binds_only_granted_fields(self):
        compile_request = {
            **fixture(),
            "judge_view": {
                "profile": "reference_aware",
                "allow": ["subject.trace"],
                "rationale": "Check the decision and whether the action ran.",
            },
        }
        request = case_request(compile_request)
        record = prepare_judge_case(request)
        system, user = record["messages"]
        self.assertEqual(system, compile_judge(compile_request)["messages"][0])
        self.assertEqual(
            user["content"],
            JUDGE_EVIDENCE_HEADER
            + 'Input:\n"Approve the change?"\n\nOutput:\n"Ask first. {{ expected }}"'
            + '\n\nTrace and tool evidence:\n[{"name":"request_approval"}]'
            + '\n\nExpected output:\n{"decision":"ask"}',
        )
        self.assertEqual(
            prepare_judge_case(
                {**request, "case": {**request["case"], "context": "changed"}}
            ),
            record,
        )
        proof = {"request": request, "expected_fingerprint": record["fingerprint"]}
        self.assertTrue(verify_judge_case(proof)["verified"])
        for field in ("input", "output", "expected", "trace"):
            altered = {
                **request,
                "case": {
                    **request["case"],
                    field: [{"name": "different"}] if field == "trace" else "different",
                },
            }
            with (
                self.subTest(field=field),
                self.assertRaisesRegex(
                    ArtifactError, "judge_case_fingerprint_mismatch"
                ),
            ):
                verify_judge_case({**proof, "request": altered})

        blind = prepare_judge_case(case_request(fixture()))
        self.assertNotIn('"decision":"ask"', blind["messages"][1]["content"])
        self.assertNotIn("request_approval", blind["messages"][1]["content"])
        for label in ("private context", "private history", "private metadata"):
            self.assertNotIn(label, encode_artifact(record).decode())

    def test_judge_case_keeps_runtime_data_out_of_system_role(self):
        request = case_request({**fixture(), "template": "Grade {{ output }}."})
        with self.assertRaisesRegex(
            ArtifactError, "judge_case_system_evidence_forbidden"
        ):
            prepare_judge_case(request)
        request = case_request(fixture())
        request["judge"]["expected_fingerprint"] = "0" * 64
        with self.assertRaisesRegex(
            ArtifactError, "judge_compile_fingerprint_mismatch"
        ):
            prepare_judge_case(request)

    def test_output_only_capture_attests_the_exact_reviewed_evidence(self):
        view = JudgeViewPolicy(profile="blind_output")
        rubric, output = "Check the wording", 'An output with "quotes"\nand newlines'
        template = (
            f"SYSTEM:\n{rubric}\n\nUSER:\n{JUDGE_EVIDENCE_HEADER}"
            + view.render_evidence_block()
        )
        binding = compile_judge_capture(
            {"value": template},
            view,
            provider_fingerprint="1" * 64,
            promptfoo_version="fixture",
        )
        rendered = template.replace("{{ output }}", output)

        def capture(actual, staged):
            prompt = encode_artifact([{"role": "user", "content": actual}]).decode()
            return capture_judge_case(
                prompt,
                {
                    "prompt": {"raw": prompt, "label": "llm-rubric"},
                    "vars": {"output": output, "rubric": staged},
                },
                binding,
            )

        expected = _fingerprint({"input": None, "output": output, "rubric": rubric})
        self.assertEqual(
            capture(rendered, rendered)["reference_evidence_sha256"], expected
        )
        blank = template.replace("{{ output }}", "")
        wrapped = f"<Output>\n{output}\n</Output>\n<Rubric>\n{blank}\n</Rubric>"
        self.assertEqual(capture(wrapped, blank)["reference_evidence_sha256"], expected)
        self.assertNotIn("reference_evidence_sha256", capture(blank, blank))
        self.assertNotIn(
            "reference_evidence_sha256", capture("Unrelated prompt", rendered)
        )
        changed = rendered.replace(rubric, "Different wording")
        self.assertNotIn("reference_evidence_sha256", capture(changed, changed))

    def test_cli_and_authenticated_http_return_identical_artifacts(self):
        request = fixture()
        record = compile_judge(request)
        verify = {"request": request, "expected_fingerprint": record["fingerprint"]}
        case = case_request(request)
        prepared = prepare_judge_case(case)
        case_proof = {"request": case, "expected_fingerprint": prepared["fingerprint"]}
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
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                for operation, message, expected in (
                    ("compile", request, record),
                    ("verify", verify, verify_compiled_judge(verify)),
                    ("case", case, prepared),
                    ("case-verify", case_proof, verify_judge_case(case_proof)),
                ):
                    body = encode_artifact(message)
                    cli = subprocess.run(
                        ["node", str(CLI), "engine", f"judge-{operation}", "-"],
                        input=body,
                        env=environment,
                        capture_output=True,
                        check=True,
                        timeout=10,
                    )
                    uri = f"http://127.0.0.1:{server.server_port}/v1/judges/{operation}"
                    headers = {
                        "Content-Type": "application/json",
                        "Authorization": f"Bearer {TOKEN}",
                    }
                    with urlopen(
                        Request(uri, data=body, headers=headers), timeout=8
                    ) as reply:
                        self.assertEqual(reply.status, 200)
                        self.assertEqual(reply.read(), cli.stdout)
                    self.assertEqual(cli.stdout, encode_artifact(expected) + b"\n")
            finally:
                server.shutdown()
                thread.join(timeout=5)
