"""Import an exported Promptfoo run against an explicit evaluation manifest."""

from __future__ import annotations

from copy import deepcopy
from dataclasses import asdict
from typing import Any

from . import __version__
from .artifacts import (
    RECORD_BYTES,
    ArtifactError,
    _DATASET_KINDS,
    _bounded_number,
    _fields,
    _fingerprint,
    _identifier,
    encode_artifact,
    summarize_matrix,
    validate_json,
)
from .contracts import EvalSetContract, EvalThreshold, MetricResult, MetricSpec
from .evaluators.registry import METRIC_IMPLEMENTATIONS
from .promptfoo_results import _SHA256, _judge_prompt_receipt, _rubric_metadata

PLAN_SCHEMA = "open-evals-promptfoo-import-plan-v1"
REPORT_SCHEMA = "open-evals-promptfoo-import-report-v1"
VERIFY_BYTES = 2 * RECORD_BYTES
JUDGE_RECEIPTS_BYTES = VERIFY_BYTES + 16 * 1024
_FIELDS = {
    "schema",
    "source_sha256",
    "prompt_id",
    "provider_id",
    "dataset",
    "dataset_kind",
    "eval_set",
    "threshold",
    "evaluators",
    "rows",
}


def _spec(value: Any) -> MetricSpec:
    fields = {"name", "metric_id", "threshold"}
    item = _fields(value, fields, fields | {"critical", "weight", "hard_fail_below"})
    name = _identifier(item["name"])
    metric = METRIC_IMPLEMENTATIONS.get(_identifier(item["metric_id"]))
    if metric is None or not metric.implementation_id.startswith("promptfoo:"):
        raise ArtifactError("not_a_promptfoo_metric")
    critical = item.get("critical", False)
    if type(critical) is not bool:
        raise ArtifactError("invalid_evaluator_options")
    threshold = EvalThreshold(
        name,
        _bounded_number(item["threshold"], 0, 100),
        weight=_bounded_number(item.get("weight", 1), 0.001, 1000),
        hard_fail_below=(
            _bounded_number(item["hard_fail_below"], 0, 100)
            if "hard_fail_below" in item
            else None
        ),
    )
    return MetricSpec(
        name,
        metric.metric_id,
        thresholds=(threshold,),
        criticality="critical" if critical else "standard",
        require_applicable=critical,
    )


def _row_id(record: dict) -> str:
    row_ids = set()
    test_case = record.get("testCase") or {}
    if not isinstance(test_case, dict):
        raise ArtifactError("invalid_promptfoo_test_case")
    for state in (record.get("vars"), test_case.get("vars")):
        if state is None:
            continue
        if not isinstance(state, dict):
            raise ArtifactError("invalid_promptfoo_row_vars")
        metadata = state.get("metadata")
        for source in (state, metadata):
            if isinstance(source, dict) and "row_id" in source:
                row_ids.add(_identifier(source["row_id"]))
    if len(row_ids) != 1:
        raise ArtifactError("promptfoo_row_identity_missing_or_conflicting")
    return row_ids.pop()


def _components(row: dict, expected: list[str]) -> dict[str, dict]:
    grading = row.get("gradingResult")
    response = row.get("response")
    failure = row.get("failureReason")
    if failure is not None and (type(failure) is not int or failure not in (0, 1, 2)):
        raise ArtifactError("invalid_promptfoo_failure_reason")
    # Promptfoo uses the row's error string for ordinary assertion failures too.
    if (
        failure == 2
        or (row.get("error") and failure != 1)
        or grading is None
        or (isinstance(response, dict) and response.get("error"))
    ):
        return {}
    if not isinstance(grading, dict):
        raise ArtifactError("invalid_promptfoo_grading")
    components = grading.get("componentResults")
    if components is None or components == []:
        components = [grading]
    if not isinstance(components, list) or len(components) != len(expected):
        raise ArtifactError("promptfoo_evaluators_do_not_match_manifest")
    named = {}
    for component in components:
        assertion = component.get("assertion") if isinstance(component, dict) else None
        if not isinstance(assertion, dict):
            raise ArtifactError("invalid_promptfoo_component")
        name = _identifier(assertion.get("metric"))
        if name in named or component.get("metric", name) != name:
            raise ArtifactError("promptfoo_grader_identity_conflict")
        named[name] = component
    if named.keys() != set(expected):
        raise ArtifactError("promptfoo_evaluators_do_not_match_manifest")
    return named


def _measurement(component: dict | None, implementation_id: str) -> dict:
    if component is None:
        return {"outcome": "inconclusive_infrastructure"}
    if component["assertion"].get("type") != implementation_id.removeprefix(
        "promptfoo:"
    ):
        raise ArtifactError("promptfoo_metric_implementation_mismatch")
    metadata = component.get("metadata") or {}
    if not isinstance(metadata, dict):
        raise ArtifactError("invalid_promptfoo_component")
    if metadata.get("graderError") or component.get("error"):
        return {"outcome": "failed_verifier"}
    passed = component.get("pass")
    if type(passed) is not bool:
        raise ArtifactError("invalid_promptfoo_component_verdict")
    score = _bounded_number(component.get("score", int(passed)), 0, 1)
    return {
        "value": round(score * 100, 4),
        "passed": passed,
        "outcome": "passed" if passed else "failed_task",
    }


def _matched_rows(plan: dict, export: Any, manifest: dict[str, list[str]]) -> dict:
    envelope = export.get("results") if isinstance(export, dict) else None
    if not isinstance(envelope, dict) or envelope.get("version") != 3:
        raise ArtifactError("unsupported_promptfoo_export")
    records = envelope.get("results")
    if not isinstance(records, list) or len(records) != len(manifest):
        raise ArtifactError("promptfoo_rows_do_not_match_manifest")
    by_id = {}
    for record in records:
        provider = record.get("provider") if isinstance(record, dict) else None
        if (
            not isinstance(provider, dict)
            or provider.get("id") != plan["provider_id"]
            or record.get("promptId") != plan["prompt_id"]
        ):
            raise ArtifactError("promptfoo_arm_mismatch")
        row_id = _row_id(record)
        if row_id not in manifest or row_id in by_id:
            raise ArtifactError("promptfoo_rows_do_not_match_manifest")
        by_id[row_id] = record
    return by_id


def _read_manifest(plan: dict) -> tuple[dict[str, MetricSpec], dict[str, list[str]]]:
    if plan["schema"] != PLAN_SCHEMA:
        raise ArtifactError("unsupported_promptfoo_plan")
    _identifier(plan["dataset"])
    _identifier(plan["eval_set"])
    if _identifier(plan["dataset_kind"]) not in _DATASET_KINDS:
        raise ArtifactError("unsupported_dataset_kind")
    _bounded_number(plan["threshold"], 0, 100)
    if any(
        not isinstance(plan[key], str) or not 1 <= len(plan[key]) <= 256
        for key in ("prompt_id", "provider_id")
    ):
        raise ArtifactError("invalid_promptfoo_arm")
    rows, evaluators = plan["rows"], plan["evaluators"]
    if (
        not isinstance(rows, list)
        or not 1 <= len(rows) <= 128
        or not isinstance(evaluators, list)
        or not 1 <= len(evaluators) <= 32
    ):
        raise ArtifactError("matrix_size_outside_limits")
    specs = {spec.name: spec for spec in map(_spec, evaluators)}
    if len(specs) != len(evaluators):
        raise ArtifactError("duplicate_evaluator_or_row_identity")
    manifest = {}
    for row in rows:
        item = _fields(row, {"row_id", "evaluators"}, {"row_id", "evaluators"})
        row_id = _identifier(item["row_id"])
        selected = item["evaluators"]
        if not isinstance(selected, list) or not 1 <= len(selected) <= len(specs):
            raise ArtifactError("invalid_promptfoo_evaluator_scope")
        names = {_identifier(key) for key in selected}
        if (
            row_id in manifest
            or len(names) != len(selected)
            or not names <= specs.keys()
        ):
            raise ArtifactError("invalid_promptfoo_evaluator_scope")
        manifest[row_id] = selected
    if sum(map(len, manifest.values())) > 512:
        raise ArtifactError("matrix_size_outside_limits")
    return specs, manifest


def read_promptfoo_collection_manifest(value: Any) -> dict[str, list[str]]:
    """Validate the import plan fields knowable before the export exists."""
    fields = _FIELDS - {"source_sha256"}
    plan = _fields(value, fields, fields)
    _, manifest = _read_manifest(plan)
    return manifest


def import_promptfoo(value: Any) -> dict:
    """Project matched measurements and recompute the Open Evals gates."""
    request = _fields(value, {"plan", "export"}, {"plan", "export"})
    try:
        validate_json(request)
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc
    if len(encode_artifact(request)) > RECORD_BYTES:
        raise ArtifactError("artifact_too_large")
    plan = _fields(request["plan"], _FIELDS, _FIELDS)
    if plan["source_sha256"] != _fingerprint(request["export"]):
        raise ArtifactError("promptfoo_source_fingerprint_mismatch")
    specs, manifest = _read_manifest(plan)
    dataset, dataset_kind, name = (
        plan[key] for key in ("dataset", "dataset_kind", "eval_set")
    )

    by_id = _matched_rows(plan, request["export"], manifest)
    results = []
    for row_id, selected in manifest.items():
        components = _components(by_id[row_id], selected)
        for key in selected:
            metric = METRIC_IMPLEMENTATIONS[specs[key].metric_id]
            results.append(
                MetricResult(
                    evaluator_name=key,
                    row_id=row_id,
                    dataset_name=dataset,
                    dataset_kind=dataset_kind,
                    metric_id=metric.metric_id,
                    metric_implementation_id=metric.implementation_id,
                    metric_implementation_version=metric.version,
                    **_measurement(components.get(key), metric.implementation_id),
                )
            )
    eval_set = EvalSetContract(
        name,
        target_slug="provided_output",
        evaluators=tuple(specs.values()),
        eval_set_threshold=EvalThreshold(
            "eval_set", _bounded_number(plan["threshold"], 0, 100)
        ),
    )
    report = {
        "schema": REPORT_SCHEMA,
        "engine_version": __version__,
        "plan": deepcopy(plan),
        "plan_fingerprint": _fingerprint(plan),
        "results": [asdict(item) for item in results],
        **summarize_matrix(eval_set, list(manifest), results, dataset),
    }
    sealed = {**report, "fingerprint": _fingerprint(report)}
    if len(encode_artifact(sealed)) >= RECORD_BYTES:
        raise ArtifactError("artifact_too_large")
    return sealed


def verify_promptfoo(value: Any) -> dict:
    """Reimport the source and match the report byte-for-byte canonically."""
    fields = {"report", "export", "expected_plan_fingerprint"}
    request = _fields(value, fields, fields)
    report = request["report"]
    if not isinstance(report, dict) or report.get("schema") != REPORT_SCHEMA:
        raise ArtifactError("unsupported_promptfoo_report")
    try:
        validate_json(request)
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc
    if len(encode_artifact(request)) > VERIFY_BYTES:
        raise ArtifactError("artifact_too_large")
    replayed = import_promptfoo(
        {"plan": report.get("plan"), "export": request["export"]}
    )
    if replayed["plan_fingerprint"] != request["expected_plan_fingerprint"]:
        raise ArtifactError("promptfoo_expected_plan_mismatch")
    if encode_artifact(replayed) != encode_artifact(report):
        raise ArtifactError("promptfoo_report_replay_mismatch")
    return {
        "verified": True,
        "fingerprint": replayed["fingerprint"],
        "decision": replayed["decision"],
    }


def project_promptfoo_judge_receipts(value: Any) -> dict:
    """Project prompt digests for explicitly selected rubric evaluators from a replayed export."""
    fields = {"schema", "source", "evaluator_views"}
    request = _fields(value, fields, fields | {"runtime"})
    views = request["evaluator_views"]
    if (
        request["schema"] != "open-evals-promptfoo-judge-receipts-request-v1"
        or not isinstance(views, dict)
        or not 1 <= len(views) <= 32
        or any(
            pin is not None and (not isinstance(pin, str) or not _SHA256.fullmatch(pin))
            for pin in views.values()
        )
    ):
        raise ArtifactError("invalid_promptfoo_judge_receipts_request")
    runtime = None
    if "runtime" in request:
        runtime_fields = {"transport", "receipt_source"}
        binding = _fields(request["runtime"], runtime_fields, runtime_fields)
        runtime = (
            _identifier(binding["transport"]),
            _identifier(binding["receipt_source"]),
        )
    source = request["source"]
    verify_promptfoo(source)
    report = source["report"]
    plan = report["plan"]
    specs, manifest = _read_manifest(plan)
    eligible = {
        name
        for names in manifest.values()
        for name in names
        if specs[name].metric_id == "llm_rubric"
    }
    if not views.keys() <= eligible:
        raise ArtifactError("invalid_promptfoo_judge_receipt_scope")
    rows = _matched_rows(plan, source["export"], manifest)
    receipts = []
    for row_id, names in manifest.items():
        selected = [name for name in names if name in views]
        if not selected:
            continue
        components = _components(rows[row_id], names)
        for name in selected:
            component = components.get(name)
            if _measurement(component, "promptfoo:llm-rubric")["outcome"] not in (
                "passed",
                "failed_task",
            ):
                raise ArtifactError("promptfoo_judge_receipt_missing")
            metadata = _rubric_metadata(component)
            if (
                metadata is not None
                and type(metadata.get("cachedResponse", False)) is not bool
            ):
                raise ArtifactError("invalid_promptfoo_judge_cache_marker")
            receipt = _judge_prompt_receipt(
                metadata,
                view_fingerprint=views[name],
                runtime=runtime,
            )
            if receipt is None:
                raise ArtifactError("promptfoo_judge_receipt_missing")
            receipts.append({"row_id": row_id, "evaluator": name, **receipt})
    projected = {
        "schema": "open-evals-promptfoo-judge-receipts-v1",
        "plan_fingerprint": report["plan_fingerprint"],
        "report_fingerprint": report["fingerprint"],
        "evaluator_views": views,
        "receipts": receipts,
    }
    return {**projected, "fingerprint": _fingerprint(projected)}


def promptfoo_case_fingerprint(row: dict) -> str:
    test_case = row.get("testCase")
    if not isinstance(test_case, dict):
        raise ArtifactError("promptfoo_release_requires_test_case")
    return _fingerprint({"testCase": test_case, "vars": row.get("vars")})


def promptfoo_release_protocol(plan: dict, export: dict) -> dict:
    """Extract fixed comparison inputs from an already replayed export."""
    metadata = export.get("metadata")
    version = metadata.get("promptfooVersion") if isinstance(metadata, dict) else None
    config, runtime = export.get("config"), export.get("runtimeOptions", {})
    if (
        not isinstance(version, str)
        or not 1 <= len(version) <= 128
        or not isinstance(config, dict)
        or not isinstance(runtime, dict)
    ):
        raise ArtifactError("promptfoo_release_requires_instrument_details")
    manifest = {row["row_id"]: row["evaluators"] for row in plan["rows"]}
    by_id = _matched_rows(plan, export, manifest)
    rows = {}
    for row_id, row in by_id.items():
        rows[row_id] = {
            "case_sha256": promptfoo_case_fingerprint(row),
            "assertions_sha256": _fingerprint(
                {
                    name: component["assertion"]
                    for name, component in _components(row, manifest[row_id]).items()
                }
            ),
            "evaluators": manifest[row_id],
        }
    return {
        "version": version,
        "config_sha256": _fingerprint(
            {
                key: value
                for key, value in config.items()
                if key not in {"prompts", "providers", "outputPath"}
            }
        ),
        "runtime_sha256": _fingerprint(runtime),
        "plan": {
            key: value
            for key, value in plan.items()
            if key not in {"source_sha256", "prompt_id", "provider_id", "rows"}
        },
        "rows": rows,
    }
