"""Bind Promptfoo judge requests to their compiled instrument and scoped case."""

from __future__ import annotations

import json
import re
from hashlib import sha256
from typing import Any

from open_evals_engine.artifacts import _fingerprint
from open_evals_engine.evidence import EVIDENCE_RUNTIME_VARIABLES, JudgeViewPolicy

_SCHEMA = "clous-promptfoo-judge-case-v1"
JUDGE_EVIDENCE_HEADER = "Evaluate this AI output using only the evidence below.\n\n"
_EVIDENCE_BOUNDARY = f"\n\nUSER:\n{JUDGE_EVIDENCE_HEADER}"
_EXPRESSION = re.compile(r"{{\s*([a-zA-Z_][\w.]*)\s*}}")
_SHA256 = re.compile(r"[a-f0-9]{64}")
_VIEW = re.compile(r"[a-f0-9]{16}")


def uses_only_judge_variables(template: str, fields: set[str]) -> bool:
    if any(match.group(1) not in fields for match in _EXPRESSION.finditer(template)):
        return False
    remainder = _EXPRESSION.sub("", template)
    return not any(marker in remainder for marker in ("{{", "{%", "{#"))


def _digest(value: Any) -> str:
    return sha256(
        json.dumps(
            value,
            sort_keys=True,
            ensure_ascii=False,
            separators=(",", ":"),
            allow_nan=False,
        ).encode("utf-8")
    ).hexdigest()


def compile_judge_capture(
    assertion: dict[str, Any],
    view: JudgeViewPolicy,
    *,
    provider_fingerprint: str,
    promptfoo_version: str,
) -> dict[str, Any] | None:
    """Describe the inputs to hash for a rubric with a verifiable variable scope."""
    fields = sorted(
        field
        for path in view.granted_paths()
        for field in EVIDENCE_RUNTIME_VARIABLES[path]
    )
    template = assertion["value"]
    if (
        template.count(_EVIDENCE_BOUNDARY) != 1
        or template.partition(_EVIDENCE_BOUNDARY)[2] != view.render_evidence_block()
    ):
        return None
    if "output" not in fields or not uses_only_judge_variables(template, set(fields)):
        return None
    binding = {
        "schema": _SCHEMA,
        "fields": fields,
        "view_fingerprint": view.fingerprint(),
    }
    rubric = template.partition(_EVIDENCE_BOUNDARY)[0].removeprefix("SYSTEM:\n")
    capture = {
        **binding,
        "instrument_sha256": _digest(
            {
                **binding,
                "assertion": assertion,
                "provider_fingerprint": provider_fingerprint,
                "promptfoo_version": promptfoo_version,
            }
        ),
    }
    if (
        fields == ["output"]
        and template.startswith("SYSTEM:\n")
        and rubric.strip()
        and uses_only_judge_variables(rubric, set())
    ):
        capture["reference_rubric_sha256"] = _fingerprint(rubric)
    return capture


def _prompt_matches_reference(
    prompt: str, rubric: str, output: str, evidence: str
) -> bool:
    output_inline = evidence == f"Output:\n{output}"
    if output_inline and prompt == rubric:
        return True
    try:
        messages = json.loads(prompt)
    except (ValueError, RecursionError):
        return False
    if not isinstance(messages, list) or any(
        not isinstance(message, dict) or message.get("role") not in ("system", "user")
        for message in messages
    ):
        return False
    rendered = [
        message.get("content") for message in messages if message["role"] == "user"
    ]
    wrapped = f"<Output>\n{output}\n</Output>\n<Rubric>\n{rubric}\n</Rubric>"
    return (output_inline and rendered == [rubric]) or (
        (output_inline or evidence == "Output:\n") and rendered == [wrapped]
    )


def capture_judge_case(
    prompt: str, context: Any, binding: Any
) -> dict[str, str] | None:
    """Hash the rendered case block and the outer grader's output value."""
    rendered = context.get("prompt") if isinstance(context, dict) else None
    if (
        not isinstance(binding, dict)
        or binding.get("schema") != _SCHEMA
        or not isinstance(rendered, dict)
        or rendered.get("label") != "llm-rubric"
        or rendered.get("raw") != prompt
    ):
        return None
    variables = context.get("vars")
    if (
        not isinstance(variables, dict)
        or "output" not in variables
        or not isinstance(variables.get("rubric"), str)
    ):
        return None
    rubric = variables["rubric"]
    if rubric.count(_EVIDENCE_BOUNDARY) != 1:
        return None
    instructions, _, evidence = rubric.partition(_EVIDENCE_BOUNDARY)
    if not evidence:
        return None
    instrument = binding.get("instrument_sha256")
    view = binding.get("view_fingerprint")
    if (
        not isinstance(instrument, str)
        or not _SHA256.fullmatch(instrument)
        or not isinstance(view, str)
        or not _VIEW.fullmatch(view)
    ):
        return None
    try:
        digest = _digest(
            {
                "schema": _SCHEMA,
                "rendered_evidence": evidence,
                "output_json": json.dumps(
                    variables["output"],
                    ensure_ascii=False,
                    separators=(",", ":"),
                    allow_nan=False,
                ),
            }
        )
    except (TypeError, ValueError, RecursionError):
        return None
    receipt = {
        "sha256": digest,
        "instrument_sha256": instrument,
        "view_fingerprint": view,
    }
    output = variables["output"]
    if (
        binding.get("reference_rubric_sha256")
        and instructions.startswith("SYSTEM:\n")
        and isinstance(output, str)
        and _prompt_matches_reference(prompt, rubric, output, evidence)
    ):
        distilled = instructions.removeprefix("SYSTEM:\n")
        if _fingerprint(distilled) == binding["reference_rubric_sha256"]:
            receipt["reference_evidence_sha256"] = _fingerprint(
                {"input": None, "output": output, "rubric": distilled.strip()}
            )
    return receipt
