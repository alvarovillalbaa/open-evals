"""Project a replayed Promptfoo rubric judgment into a held-out review case."""

from __future__ import annotations

from hashlib import sha256
from typing import Any

from ..artifacts import PLAN_BYTES, ArtifactError, _fields, _fingerprint, _identifier
from ..promptfoo import _components, _matched_rows, verify_promptfoo
from .heldout import PROMPTFOO_CASE_SCHEMA, _bounded
from .promptfoo_source import _case_inputs, _judge_prompt, _pin, _require_uncached


def project_promptfoo_review_case(value: Any) -> dict[str, Any]:
    """Recompute the saved score and bind it to a blinded review case."""
    fields = {"id", "group", "row_id", "evaluator", "judge", "source"}
    request = _fields(value, fields, fields)
    case_id, group, row_id, evaluator = (
        _identifier(request[key]) for key in ("id", "group", "row_id", "evaluator")
    )
    judge_fields = {
        "provider",
        "model",
        "artifacts_sha256",
        "assertion_provider_sha256",
    }
    judge = _fields(request["judge"], judge_fields, judge_fields)
    provider, model = _identifier(judge["provider"]), _identifier(judge["model"])
    artifacts = _pin(judge["artifacts_sha256"])
    provider_pin = _pin(judge["assertion_provider_sha256"])
    source = request["source"]
    verify_promptfoo(source)
    report, export = source["report"], source["export"]
    _require_uncached(export)
    plan = report["plan"]
    manifest = {row["row_id"]: row["evaluators"] for row in plan["rows"]}
    if evaluator not in manifest.get(row_id, ()):
        raise ArtifactError("promptfoo_calibration_evaluator_out_of_scope")
    raw = _matched_rows(plan, export, manifest)[row_id]
    inputs = _case_inputs(raw)
    if "input" not in inputs["vars"]:
        raise ArtifactError("promptfoo_calibration_case_missing")
    test_case = raw["testCase"]
    assertions = test_case.get("assert")
    if not isinstance(assertions, list):
        raise ArtifactError("promptfoo_calibration_rubric_missing")
    rubrics = [
        assertion
        for assertion in assertions
        if isinstance(assertion, dict) and assertion.get("metric") == evaluator
    ]
    if len(rubrics) != 1 or rubrics[0].get("type") != "llm-rubric":
        raise ArtifactError("promptfoo_calibration_rubric_missing")
    rubric = rubrics[0]
    text, binding = rubric.get("value"), rubric.get("provider")
    if not isinstance(text, str) or not text.strip():
        raise ArtifactError("invalid_calibration_review_rubric")
    if (
        not isinstance(binding, (str, dict))
        or not binding
        or _fingerprint(binding) != provider_pin
    ):
        raise ArtifactError("promptfoo_calibration_provider_pin_mismatch")
    options = test_case.get("options", {})
    metadata = export.get("metadata")
    version = metadata.get("promptfooVersion") if isinstance(metadata, dict) else None
    if (
        not isinstance(options, dict)
        or not isinstance(version, str)
        or not 1 <= len(version) <= 128
    ):
        raise ArtifactError("invalid_promptfoo_calibration_instrument")

    result = next(
        item
        for item in report["results"]
        if item["row_id"] == row_id and item["evaluator_name"] == evaluator
    )
    if result["metric_id"] != "llm_rubric":
        raise ArtifactError("promptfoo_calibration_rubric_missing")
    measurement = None
    rendered_pin = None
    if result["value"] is not None:
        component = _components(raw, manifest[row_id]).get(evaluator)
        rendered = _judge_prompt(component)
        if component["assertion"] != rubric:
            raise ArtifactError("promptfoo_calibration_rubric_changed")
        rendered_pin = sha256(rendered.encode("utf-8")).hexdigest()
        measurement = {
            "request_id": "promptfoo-"
            + _fingerprint(
                {"export": plan["source_sha256"], "row": row_id, "evaluator": evaluator}
            ),
            "score": round(result["value"] / 100, 6),
        }
    instrument = {
        "provider": provider,
        "model": model,
        "prompt_sha256": _fingerprint(
            {
                "artifacts": artifacts,
                "promptfoo_version": version,
                "assertion": rubric,
                "options": options,
            }
        ),
    }
    case = {
        "schema": PROMPTFOO_CASE_SCHEMA,
        "id": case_id,
        "group": group,
        "source_sha256": _fingerprint(
            {
                "report": report["fingerprint"],
                "row": row_id,
                "evaluator": evaluator,
                "rendered_prompt": rendered_pin,
                "instrument": instrument,
            }
        ),
        "instrument": instrument,
        "evidence": {
            "input": inputs["vars"]["input"],
            "output": inputs["output"],
            "rubric": text,
        },
        "observation": measurement,
    }
    _bounded(case, PLAN_BYTES)
    return case
