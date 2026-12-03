"""Render and collect score-free calibration evidence in a local Promptfoo run."""

from __future__ import annotations

import json
import re
from dataclasses import replace
from pathlib import Path
from typing import Any

from open_evals_engine.artifacts import ArtifactError
from open_evals_engine.calibration.paired import _ID, _PIN, _exact, _identity
from open_evals_engine.contracts import EvalCase, EvalSetContract, extract_text
from open_evals_engine.judge_capture import capture_judge_case
from open_evals_engine.promptfoo_results import rubric_component_metadata
from open_evals_engine.run_plan import decoded_plan_metadata

_VIEW = re.compile(r"[a-f0-9]{16}")
_RECEIPT = {"sha256", "instrument_sha256", "view_fingerprint"}


def resolve_local_promptfoo_entry(package: Path, expected_version: str) -> Path:
    """Resolve the exact installed package entry without a registry lookup."""
    package = package.resolve()
    error = "Calibration preview requires the pinned installed Promptfoo build"
    try:
        metadata = json.loads((package / "package.json").read_text(encoding="utf-8"))
        if metadata["version"] != expected_version:
            raise ValueError(error)
        path = (package / metadata["bin"]["promptfoo"]).resolve()
    except (OSError, TypeError, KeyError, json.JSONDecodeError) as exc:
        raise ValueError(error) from exc
    if not path.is_relative_to(package) or not path.is_file():
        raise ValueError(error)
    return path


def local_preview_environment(
    run_dir: Path, *, provider_root: Path, python: str, path: str
) -> dict[str, str]:
    """Construct the allowlisted environment for a receipt-only renderer."""
    return {
        "PATH": path,
        "HOME": str(run_dir),
        "TMPDIR": str(run_dir),
        "XDG_CONFIG_HOME": str(run_dir / ".config"),
        "XDG_CACHE_HOME": str(run_dir / ".cache"),
        "PROMPTFOO_CONFIG_DIR": str(run_dir / ".promptfoo"),
        "PROMPTFOO_CACHE_PATH": str(run_dir / ".promptfoo-cache"),
        "PYTHONPATH": str(provider_root),
        "PYTHONDONTWRITEBYTECODE": "1",
        "PROMPTFOO_PYTHON": python,
        "PROMPTFOO_DISABLE_TELEMETRY": "true",
        "PROMPTFOO_DISABLE_REMOTE_GENERATION": "true",
        "PROMPTFOO_DISABLE_REF_PARSER": "true",
        "PROMPTFOO_DISABLE_UPDATE": "true",
        "PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS": "true",
    }


def validate_preview_reservation(
    plan: object,
    *,
    status: str,
    slot: str,
    dataset_sealed: bool,
    dataset_sha256: object,
) -> None:
    """Require an unstarted, provided-output calibration bound to a sealed revision."""
    if (
        status != "queued"
        or not isinstance(plan, dict)
        or plan.get("mode") not in ("calibration", "certification")
        or plan.get("target_kind") != "provided_output"
        or decoded_plan_metadata(plan).get("calibration_slot") != slot
        or not dataset_sealed
        or not isinstance(dataset_sha256, str)
        or not _PIN.fullmatch(dataset_sha256)
    ):
        raise ValueError("Preview requires a reserved provided-output calibration run")


def select_preview_rubric(
    eval_set: EvalSetContract,
    pairs: list[EvalCase],
    *,
    aliases: dict[str, str],
    evaluator: str,
) -> EvalSetContract:
    """Keep the single reserved model rubric after checking exact cohort coverage."""
    if len(pairs) != len(aliases) or {pair.row_id for pair in pairs} != aliases.keys():
        raise ValueError("Private row aliases must cover the full reserved cohort")
    selected = tuple(
        metric
        for metric in eval_set.evaluators
        if metric.name == evaluator and metric.metric_id == "llm_rubric"
    )
    if len(selected) != 1:
        raise ValueError("Calibration requires one reserved model rubric")
    return replace(eval_set, evaluators=selected)


def _validate_literal(value: Any) -> None:
    error = "Calibration preview requires literal case values"
    if isinstance(value, str):
        if value.lstrip().startswith(("file://", "package:", "npm:")) or any(
            marker in value for marker in ("{{", "{%", "{#")
        ):
            raise ArtifactError(error)
    elif isinstance(value, dict):
        if "$ref" in value:
            raise ArtifactError(error)
        for item in value.values():
            _validate_literal(item)
    elif isinstance(value, (list, tuple)):
        for item in value:
            _validate_literal(item)


def configure_local_preview(
    config: dict[str, Any], *, provider_id: str
) -> dict[str, Any]:
    """Replace the target and judge with a trusted local receipt-only provider."""
    tests = []
    for test in config["tests"]:
        _validate_literal(test["vars"])
        assertions = test["assert"]
        if len(assertions) != 1 or assertions[0].get("type") != "llm-rubric":
            raise ArtifactError("Every preview row must use the selected rubric")
        assertion = assertions[0]
        provider = assertion["provider"]
        capture = provider.get("config", {}).get("judge_capture")
        if not capture:
            raise ArtifactError("Selected rubric cannot capture case evidence")
        local = {
            "id": provider_id,
            "label": provider["label"],
            "config": {"role": "judge", "judge_capture": capture},
        }
        tests.append({**test, "assert": [{**assertion, "provider": local}]})
    return {
        **config,
        "providers": [{"id": provider_id, "config": {"role": "target"}}],
        "tests": tests,
    }


def call_preview_provider(
    prompt: str, options: dict[str, Any], context: dict[str, Any]
) -> dict[str, Any]:
    config = options["config"]
    if config["role"] == "target":
        return {"output": extract_text(context["vars"]["output"])}
    if config["role"] == "judge":
        case = capture_judge_case(prompt, context, config["judge_capture"])
        if case is not None:
            # Promptfoo requires a well-formed rubric response to carry metadata.
            return {
                "output": '{"pass":true,"score":1}',
                "metadata": {
                    "calibration_preview": {key: case[key] for key in _RECEIPT}
                },
            }
    return {"error": "Calibration preview requires a declared case binding"}


def project_preview_receipts(value: Any) -> dict[str, Any]:
    """Build a source preview from receipts already aliased by a trusted renderer."""
    inputs = _exact(value, {"id", "dataset_sha256", "expected_rows", "captures"})
    slot = _identity(inputs["id"], _ID)
    dataset = _identity(inputs["dataset_sha256"], _PIN)
    expected, captures = inputs["expected_rows"], inputs["captures"]
    mismatch = "Rendered rows do not match the reserved calibration cohort"
    if (
        not isinstance(expected, list)
        or not isinstance(captures, list)
        or not 1 <= len(expected) == len(captures) <= 2048
    ):
        raise ArtifactError(mismatch)
    cohort = {_identity(row, _ID) for row in expected}
    if len(cohort) != len(expected):
        raise ArtifactError(mismatch)
    rows, instruments, views = {}, set(), set()
    for capture in captures:
        entry = _exact(capture, {"row_id", *_RECEIPT})
        row = _identity(entry["row_id"], _ID)
        if row not in cohort or row in rows:
            raise ArtifactError(mismatch)
        rows[row] = _identity(entry["sha256"], _PIN)
        instruments.add(_identity(entry["instrument_sha256"], _PIN))
        views.add(_identity(entry["view_fingerprint"], _VIEW))
    if len(instruments) != 1 or len(views) != 1:
        raise ArtifactError("Calibration preview must use one instrument and view")
    return {
        "id": slot,
        "dataset_sha256": dataset,
        "instrument_sha256": instruments.pop(),
        "rows": rows,
    }


def project_local_render(
    response: dict[str, Any],
    *,
    slot: str,
    dataset_sha256: str,
    evaluator: str,
    aliases: dict[str, str],
) -> dict[str, Any]:
    """Collect uncached rubric receipts and replace private row IDs with aliases."""
    if response.get("status") != "completed":
        raise ArtifactError("Promptfoo could not render the reserved calibration rows")
    output = response.get("output_items")
    mismatch = "Rendered rows do not match the reserved calibration cohort"
    if not isinstance(output, list) or len(output) != len(aliases):
        raise ArtifactError(mismatch)
    captures = []
    for item in output:
        if not isinstance(item, dict):
            raise ArtifactError(mismatch)
        row_id, assertions = item.get("row_id"), item.get("results")
        if (
            not isinstance(row_id, str)
            or row_id not in aliases
            or not isinstance(assertions, list)
            or len(assertions) != 1
            or not isinstance(assertions[0], dict)
            or assertions[0].get("name") != evaluator
        ):
            raise ArtifactError(mismatch)
        metadata = rubric_component_metadata(assertions[0])
        if metadata is None or metadata.get("cachedResponse"):
            raise ArtifactError("Calibration preview requires a fresh local render")
        receipt = _exact(metadata.get("calibration_preview"), _RECEIPT)
        captures.append({"row_id": aliases[row_id], **receipt})
    return project_preview_receipts(
        {
            "id": slot,
            "dataset_sha256": dataset_sha256,
            "expected_rows": list(aliases.values()),
            "captures": captures,
        }
    )
