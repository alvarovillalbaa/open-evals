"""Bind rubric measurements from Promptfoo to the paired calibration protocol."""

from __future__ import annotations

import re
from hashlib import sha256
from typing import Any

from open_evals_engine.artifacts import (
    PLAN_BYTES,
    ArtifactError,
    _DATASET_KINDS,
    _fields,
    _fingerprint,
    _identifier,
    encode_artifact,
    validate_json,
)
from open_evals_engine.promptfoo import (
    VERIFY_BYTES,
    _components,
    _matched_rows,
    verify_promptfoo,
)
from open_evals_engine.promptfoo_results import _rendered_rubric_text

PROJECTION_BYTES = VERIFY_BYTES + 4096
_PIN = re.compile(r"[a-f0-9]{64}")
_SLOT = "open_evals_calibration_run"
_REFERENCE_LABEL = "Reference answer:"
_REFERENCE_PREFIX = f"\n\n{_REFERENCE_LABEL}\n"


def _pin(value: Any) -> str:
    if not isinstance(value, str) or not _PIN.fullmatch(value):
        raise ArtifactError("invalid_promptfoo_calibration_pin")
    return value


def _exact(value: Any, fields: set[str]) -> dict[str, Any]:
    return _fields(value, fields, fields)


def _common_golden_prompt(row: dict[str, Any], *, view: str, reference: str) -> str:
    prompt = row["judge_prompt"]
    if not isinstance(prompt, str) or not prompt.strip():
        raise ArtifactError("promptfoo_calibration_judge_receipt_missing")
    variables = row["vars"]
    if view == "baseline":
        if "expected" in variables:
            raise ArtifactError("promptfoo_golden_reference_in_baseline")
    else:
        suffix = _REFERENCE_PREFIX + reference
        if variables.get("expected") != reference or not prompt.endswith(suffix):
            raise ArtifactError("promptfoo_golden_reference_missing_or_changed")
        prompt = prompt.removesuffix(suffix)
    if not prompt.strip() or any(
        line.lstrip().startswith(_REFERENCE_LABEL) for line in prompt.splitlines()
    ):
        raise ArtifactError("promptfoo_golden_reference_in_baseline")
    return prompt


def preview_promptfoo_calibration(value: Any) -> dict[str, Any]:
    """Seal expected rubric inputs and instrument details without scoring."""
    fields = {"id", "dataset", "instrument", "rows"}
    request = _fields(value, fields, fields | {"golden"})
    try:
        validate_json(request)
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc
    if len(encode_artifact(request)) > PLAN_BYTES:
        raise ArtifactError("artifact_too_large")
    run_id = _identifier(request["id"])
    dataset = _exact(request["dataset"], {"name", "kind"})
    _identifier(dataset["name"])
    if _identifier(dataset["kind"]) not in _DATASET_KINDS:
        raise ArtifactError("unsupported_dataset_kind")
    instrument = _exact(
        request["instrument"],
        {
            "artifacts_sha256",
            "promptfoo_version",
            "prompt_id",
            "provider_id",
            "evaluator",
        },
    )
    _pin(instrument["artifacts_sha256"])
    evaluator = _identifier(instrument["evaluator"])
    for key in ("promptfoo_version", "prompt_id", "provider_id"):
        if not isinstance(instrument[key], str) or not 1 <= len(instrument[key]) <= 256:
            raise ArtifactError("invalid_promptfoo_calibration_instrument")

    rows = request["rows"]
    if not isinstance(rows, dict) or not 1 <= len(rows) <= 128:
        raise ArtifactError("invalid_promptfoo_calibration_rows")
    view, references = None, {}
    if "golden" in request:
        golden = _exact(request["golden"], {"view", "references"})
        view, references = golden["view"], _exact(golden["references"], set(rows))
        if view not in ("baseline", "candidate") or any(
            not isinstance(reference, str) or not reference.strip()
            for reference in references.values()
        ):
            raise ArtifactError("invalid_promptfoo_golden_view")
    evidence = {}
    grading_inputs = {}
    prompt_field = "judge_prompt" if view else "judge_prompt_sha256"
    for row_id, raw in rows.items():
        _identifier(row_id)
        row = _exact(raw, {"vars", "output", "assertion", prompt_field})
        assertion = row["assertion"]
        if (
            not isinstance(row["vars"], dict)
            or not isinstance(assertion, dict)
            or assertion.get("type") != "llm-rubric"
            or assertion.get("metric") != evaluator
        ):
            raise ArtifactError("invalid_promptfoo_calibration_row")
        case = {"dataset": dataset, "vars": row["vars"], "output": row["output"]}
        if view:
            reference = references[row_id]
            common_prompt = _common_golden_prompt(row, view=view, reference=reference)
            prompt_sha = sha256(common_prompt.encode("utf-8")).hexdigest()
            case["vars"] = {
                key: item for key, item in row["vars"].items() if key != "expected"
            }
            case["reference"] = reference
        else:
            prompt_sha = _pin(row[prompt_field])
        evidence[row_id] = _fingerprint(case)
        grading_inputs[row_id] = {
            "assertion": assertion,
            "judge_prompt_sha256": prompt_sha,
        }
    return {
        "id": run_id,
        "dataset_sha256": _fingerprint({"dataset": dataset, "rows": evidence}),
        "rows": evidence,
        "instrument_sha256": _fingerprint(
            {"instrument": instrument, "rows": grading_inputs}
        ),
        **({"golden_view": view} if view else {}),
    }


def _case_inputs(raw: dict) -> dict[str, Any]:
    response, test_case = raw.get("response"), raw.get("testCase")
    variables = raw.get("vars")
    if (
        not isinstance(test_case, dict)
        or not isinstance(variables, dict)
        or encode_artifact(variables) != encode_artifact(test_case.get("vars"))
        or not isinstance(response, dict)
        or "output" not in response
        or response.get("images")
        or response.get("audio")
    ):
        raise ArtifactError("promptfoo_calibration_case_missing")
    return {"vars": variables, "output": response["output"]}


def _judge_prompt(rubric: dict | None) -> str:
    receipt = rubric.get("metadata") if rubric else None
    rendered = _rendered_rubric_text(receipt if isinstance(receipt, dict) else None)
    if rendered is None or receipt.get("cachedResponse"):
        raise ArtifactError("promptfoo_calibration_judge_receipt_missing")
    return rendered


def _observed_row(raw: dict, evaluator: str) -> dict[str, Any]:
    evidence = _case_inputs(raw)
    rubric = _components(raw, [evaluator]).get(evaluator)
    rendered = _judge_prompt(rubric)
    return {**evidence, "assertion": rubric["assertion"], "judge_prompt": rendered}


def _require_uncached(export: dict) -> None:
    runtime = export.get("runtimeOptions")
    if not isinstance(runtime, dict) or runtime.get("cache") is not False:
        raise ArtifactError("promptfoo_calibration_requires_uncached_run")


def project_promptfoo_calibration(value: Any) -> dict[str, Any]:
    """Replay the original export and derive the reserved measurements."""
    fields = {"id", "check", "evaluator", "artifacts_sha256", "source"}
    request = _fields(value, fields, fields | {"golden"})
    run_id, evaluator = _identifier(request["id"]), _identifier(request["evaluator"])
    check = request["check"]
    if check not in ("stability", "labels", "golden"):
        raise ArtifactError("unsupported_paired_calibration_check")
    if (check == "golden") != ("golden" in request):
        raise ArtifactError("invalid_promptfoo_golden_view")
    artifacts = _pin(request["artifacts_sha256"])
    source = request["source"]
    verify_promptfoo(source)
    report, export = source["report"], source["export"]
    plan = report["plan"]
    config, metadata = export.get("config"), export.get("metadata")
    scope = config.get("metadata") if isinstance(config, dict) else None
    if not isinstance(scope, dict) or scope.get(_SLOT) != run_id:
        raise ArtifactError("promptfoo_calibration_run_not_reserved")
    _require_uncached(export)
    manifest = {row["row_id"]: row["evaluators"] for row in plan["rows"]}
    if any(names != [evaluator] for names in manifest.values()):
        raise ArtifactError("promptfoo_calibration_requires_one_rubric_per_row")
    by_id = _matched_rows(plan, export, manifest)
    scores = {item["row_id"]: item for item in report["results"]}
    rows = {}
    for row_id, raw in by_id.items():
        result = scores[row_id]
        if result["metric_id"] != "llm_rubric" or type(result["passed"]) is not bool:
            raise ArtifactError("promptfoo_calibration_measurement_unavailable")
        row = _observed_row(raw, evaluator)
        if check != "golden":
            row["judge_prompt_sha256"] = sha256(
                row.pop("judge_prompt").encode("utf-8")
            ).hexdigest()
        rows[row_id] = row
    preview = preview_promptfoo_calibration(
        {
            "id": run_id,
            "dataset": {"name": plan["dataset"], "kind": plan["dataset_kind"]},
            "instrument": {
                "artifacts_sha256": artifacts,
                "promptfoo_version": metadata.get("promptfooVersion")
                if isinstance(metadata, dict)
                else None,
                "prompt_id": plan["prompt_id"],
                "provider_id": plan["provider_id"],
                "evaluator": evaluator,
            },
            "rows": rows,
            **({"golden": request["golden"]} if check == "golden" else {}),
        }
    )
    return {
        "id": run_id,
        "source_sha256": plan["source_sha256"],
        "instrument_sha256": preview["instrument_sha256"],
        **({"golden_view": preview["golden_view"]} if check == "golden" else {}),
        "rows": {
            row_id: {
                "evidence_sha256": digest,
                "value": ("pass" if scores[row_id]["passed"] else "fail")
                if check == "labels"
                else scores[row_id]["value"],
            }
            for row_id, digest in preview["rows"].items()
        },
    }
