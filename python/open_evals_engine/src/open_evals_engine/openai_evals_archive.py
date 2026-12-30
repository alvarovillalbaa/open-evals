"""Replay completed OpenAI Evals archives without calling the provider."""

from __future__ import annotations

import re
from collections import Counter
from copy import deepcopy
from dataclasses import asdict
from typing import Any

from . import __version__
from .artifacts import (
    RECORD_BYTES,
    ArtifactError,
    _DATASET_KINDS,
    _bounded_number,
    _case_path,
    _fields,
    _fingerprint,
    _identifier,
    encode_artifact,
    summarize_matrix,
    validate_json,
)
from .contracts import EvalSetContract, EvalThreshold, MetricResult, MetricSpec
from .contracts.core import resolve_case_path

PLAN_SCHEMA = "open-evals-openai-archive-plan-v1"
REPORT_SCHEMA = "open-evals-openai-archive-report-v1"
VERIFY_BYTES = 2 * RECORD_BYTES
_PLAN_FIELDS = {
    "schema",
    "source_sha256",
    "dataset",
    "dataset_kind",
    "eval_set",
    "row_id_path",
    "rows",
    "threshold",
    "evaluators",
}
_STATUS_COUNTS = {"pass": "passed", "fail": "failed", "error": "errored"}
_HASH = re.compile(r"[a-f0-9]{64}")
_JSONL_OBSERVATIONS = {"output", "trace", "agent_chain_trace"}


def _bounded(value: Any, limit: int) -> bytes:
    try:
        validate_json(value)
        raw = encode_artifact(value)
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc
    if len(raw) > limit:
        raise ArtifactError("artifact_too_large")
    return raw


def _name(value: Any) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > 256:
        raise ArtifactError("invalid_openai_evals_criterion_name")
    return value


def _read_archive(value: Any) -> tuple[dict, dict, list[dict]]:
    keys = {"evaluation", "run", "output_items"}
    archive = _fields(value, keys, keys)
    definition, run, items = (
        archive[key] for key in ("evaluation", "run", "output_items")
    )
    if not isinstance(definition, dict) or definition.get("object") != "eval":
        raise ArtifactError("invalid_openai_evals_definition")
    eval_id = _identifier(definition.get("id"))
    if (
        not isinstance(run, dict)
        or run.get("object") != "eval.run"
        or run.get("eval_id") != eval_id
        or run.get("status") not in ("completed", "succeeded")
        or run.get("error") is not None
    ):
        raise ArtifactError("openai_evals_run_not_complete_or_mismatched")
    run_id = _identifier(run.get("id"))
    criteria = definition.get("testing_criteria")
    if not isinstance(criteria, list) or not 1 <= len(criteria) <= 32:
        raise ArtifactError("invalid_openai_evals_criteria")
    types = {}
    for criterion in criteria:
        if not isinstance(criterion, dict):
            raise ArtifactError("invalid_openai_evals_criteria")
        name = _name(criterion.get("name"))
        if name in types:
            raise ArtifactError("duplicate_openai_evals_criterion")
        types[name] = _identifier(criterion.get("type"))

    counts = run.get("result_counts")
    if (
        not isinstance(items, list)
        or not 1 <= len(items) <= 1024
        or not isinstance(counts, dict)
    ):
        raise ArtifactError("invalid_openai_evals_item_counts")
    if any(
        type(counts.get(key)) is not int for key in ("total", *_STATUS_COUNTS.values())
    ):
        raise ArtifactError("invalid_openai_evals_item_counts")
    seen_ids, seen_datasource_ids, statuses = set(), set(), Counter()
    for item in items:
        if (
            not isinstance(item, dict)
            or item.get("object") != "eval.run.output_item"
            or item.get("eval_id") != eval_id
            or item.get("run_id") != run_id
            or not isinstance(item.get("datasource_item"), dict)
        ):
            raise ArtifactError("openai_evals_item_run_mismatch")
        item_id = _identifier(item.get("id"))
        datasource_id = item.get("datasource_item_id")
        if (
            item_id in seen_ids
            or type(datasource_id) is not int
            or datasource_id < 0
            or datasource_id in seen_datasource_ids
        ):
            raise ArtifactError("openai_evals_item_identity_invalid")
        status = item.get("status")
        sample = item.get("sample")
        if (
            not isinstance(status, str)
            or status not in _STATUS_COUNTS
            or sample is not None
            and not isinstance(sample, dict)
            or status != "error"
            and (
                item.get("error") is not None or (sample or {}).get("error") is not None
            )
        ):
            raise ArtifactError("openai_evals_item_status_invalid")
        seen_ids.add(item_id)
        seen_datasource_ids.add(datasource_id)
        statuses[_STATUS_COUNTS[status]] += 1
    if counts["total"] != len(items) or any(
        counts[key] != statuses[key] for key in _STATUS_COUNTS.values()
    ):
        raise ArtifactError("openai_evals_item_counts_mismatch")
    source = {
        "eval_id": eval_id,
        "run_id": run_id,
        "instrument_sha256": _fingerprint(criteria),
        "row_count": len(items),
        "result_counts": {
            key: counts[key] for key in ("total", *_STATUS_COUNTS.values())
        },
    }
    return source, types, items


def pin_openai_evals(value: Any) -> dict:
    """Identify a complete archived run and its saved grader definition."""
    _bounded(value, RECORD_BYTES)
    source, _, _ = _read_archive(value)
    return {**source, "source_sha256": _fingerprint(value)}


def openai_evals_spec(value: Any) -> MetricSpec:
    required = {"name", "provider_name", "criterion_type", "score_range", "threshold"}
    item = _fields(
        value,
        required,
        required | {"result_name", "critical", "weight", "hard_fail_below"},
    )
    name = _identifier(item["name"])
    _name(item["provider_name"])
    _name(item.get("result_name", item["provider_name"]))
    kind = _identifier(item["criterion_type"])
    score_range = item["score_range"]
    if (
        not isinstance(score_range, list)
        or len(score_range) != 2
        or _bounded_number(score_range[0], -1e9, 1e9)
        >= _bounded_number(score_range[1], -1e9, 1e9)
        or type(item.get("critical", False)) is not bool
    ):
        raise ArtifactError("invalid_openai_evals_grader_policy")
    critical = item.get("critical", False)
    return MetricSpec(
        name,
        f"openai-evals:{kind}",
        thresholds=(
            EvalThreshold(
                name,
                _bounded_number(item["threshold"], 0, 100),
                weight=_bounded_number(item.get("weight", 1), 0.001, 1000),
                hard_fail_below=(
                    _bounded_number(item["hard_fail_below"], 0, 100)
                    if "hard_fail_below" in item
                    else None
                ),
            ),
        ),
        criticality="critical" if critical else "standard",
        require_applicable=critical,
    )


def _read_evaluators(plan: dict, criteria: dict) -> list[tuple[dict, MetricSpec]]:
    raw = plan["evaluators"]
    if not isinstance(raw, list) or len(raw) != len(criteria):
        raise ArtifactError("openai_evals_graders_do_not_match_manifest")
    evaluators = [(item, openai_evals_spec(item)) for item in raw]
    if (
        len({spec.name for _, spec in evaluators}) != len(criteria)
        or len({_result_name(item) for item, _ in evaluators}) != len(criteria)
        or {item["provider_name"]: item["criterion_type"] for item, _ in evaluators}
        != criteria
    ):
        raise ArtifactError("openai_evals_graders_do_not_match_manifest")
    return evaluators


def _result_name(item: dict) -> str:
    return item.get("result_name", item["provider_name"])


def _read_results(item: dict, expected: set[str]) -> dict[str, dict]:
    if item["status"] == "error":
        return {}
    values = item.get("results")
    if not isinstance(values, list) or len(values) != len(expected):
        raise ArtifactError("openai_evals_graders_do_not_match_manifest")
    results = {}
    for value in values:
        name = value.get("name") if isinstance(value, dict) else None
        if not isinstance(name, str) or name not in expected or name in results:
            raise ArtifactError("openai_evals_graders_do_not_match_manifest")
        results[name] = value
    return results


def _measurement(value: dict | None, score_range: list) -> dict:
    if value is None:
        return {"outcome": "inconclusive_infrastructure"}
    sample = value.get("sample")
    if (
        value.get("error") is not None
        or isinstance(sample, dict)
        and sample.get("error") is not None
    ):
        return {"outcome": "failed_verifier"}
    passed = value.get("passed")
    if type(passed) is not bool:
        raise ArtifactError("invalid_openai_evals_grader_verdict")
    low, high = score_range
    score = _bounded_number(value.get("score"), low, high)
    return {
        "value": round((score - low) / (high - low) * 100, 4),
        "passed": passed,
        "outcome": "passed" if passed else "failed_task",
    }


def import_openai_evals(value: Any) -> dict:
    """Apply portable gates to a pinned, complete set of archived measurements."""
    request = _fields(value, {"plan", "archive"}, {"plan", "archive"})
    _bounded(request, RECORD_BYTES)
    plan = _fields(request["plan"], _PLAN_FIELDS, _PLAN_FIELDS)
    if (
        plan["schema"] != PLAN_SCHEMA
        or _identifier(plan["dataset_kind"]) not in _DATASET_KINDS
    ):
        raise ArtifactError("unsupported_openai_evals_plan")
    if plan["source_sha256"] != _fingerprint(request["archive"]):
        raise ArtifactError("openai_evals_source_fingerprint_mismatch")
    source, criteria, items = _read_archive(request["archive"])
    dataset, name = _identifier(plan["dataset"]), _identifier(plan["eval_set"])
    path = _case_path(plan["row_id_path"])
    rows = plan["rows"]
    if (
        not isinstance(rows, list)
        or len(rows) != len(items)
        or len(rows) * len(criteria) > 4096
    ):
        raise ArtifactError("openai_evals_rows_do_not_match_manifest")
    row_ids = [_identifier(row) for row in rows]
    by_id = {
        _identifier(resolve_case_path(item["datasource_item"], path)): item
        for item in items
    }
    if len(by_id) != len(rows) or set(row_ids) != by_id.keys():
        raise ArtifactError("openai_evals_rows_do_not_match_manifest")
    evaluators = _read_evaluators(plan, criteria)
    result_names = {_result_name(item) for item, _ in evaluators}
    results = []
    for row_id in row_ids:
        archived_item = by_id[row_id]
        observations = _read_results(archived_item, result_names)
        row_results = []
        for item, spec in evaluators:
            row_results.append(
                MetricResult(
                    evaluator_name=spec.name,
                    row_id=row_id,
                    dataset_name=dataset,
                    dataset_kind=plan["dataset_kind"],
                    metric_id=spec.metric_id,
                    metric_implementation_id=spec.metric_id,
                    **_measurement(
                        observations.get(_result_name(item)), item["score_range"]
                    ),
                )
            )
        if all(result.passed is not None for result in row_results):
            status = "pass" if all(result.passed for result in row_results) else "fail"
            if archived_item["status"] != status:
                raise ArtifactError("openai_evals_item_verdict_mismatch")
        results.extend(row_results)
    contract = EvalSetContract(
        name,
        target_slug="provided_output",
        evaluators=tuple(spec for _, spec in evaluators),
        eval_set_threshold=EvalThreshold(
            "eval_set", _bounded_number(plan["threshold"], 0, 100)
        ),
    )
    report = {
        "schema": REPORT_SCHEMA,
        "engine_version": __version__,
        "plan": deepcopy(plan),
        "plan_fingerprint": _fingerprint(plan),
        "source": source,
        "results": [asdict(result) for result in results],
        **summarize_matrix(contract, row_ids, results, dataset),
    }
    sealed = {**report, "fingerprint": _fingerprint(report)}
    _bounded(sealed, RECORD_BYTES)
    return sealed


def verify_openai_evals(value: Any) -> dict:
    """Recompute a report from the archive and the separately retained plan pin."""
    keys = {"report", "archive", "expected_plan_fingerprint"}
    request = _fields(value, keys, keys)
    _bounded(request, VERIFY_BYTES)
    report, pin = request["report"], request["expected_plan_fingerprint"]
    if not isinstance(report, dict) or report.get("schema") != REPORT_SCHEMA:
        raise ArtifactError("unsupported_openai_evals_report")
    if (
        not isinstance(pin, str)
        or not _HASH.fullmatch(pin)
        or _fingerprint(report.get("plan")) != pin
    ):
        raise ArtifactError("openai_evals_expected_plan_mismatch")
    replayed = import_openai_evals(
        {"plan": report["plan"], "archive": request["archive"]}
    )
    if encode_artifact(replayed) != encode_artifact(report):
        raise ArtifactError("openai_evals_report_replay_mismatch")
    return {
        "verified": True,
        "fingerprint": replayed["fingerprint"],
        "decision": replayed["decision"],
    }


def openai_evals_release_protocol(
    plan: dict, archive: dict, observation_fields: Any
) -> dict:
    """Extract fixed comparison inputs from an already verified archive."""
    source = archive["run"].get("data_source")
    mode = source.get("type") if isinstance(source, dict) else None
    if mode not in ("jsonl", "responses", "completions"):
        raise ArtifactError("openai_evals_release_requires_data_source_type")
    if (
        not isinstance(observation_fields, list)
        or len(observation_fields) > len(_JSONL_OBSERVATIONS)
        or any(
            not isinstance(field, str) or field not in _JSONL_OBSERVATIONS
            for field in observation_fields
        )
        or len(set(observation_fields)) != len(observation_fields)
        or mode != "jsonl"
        and observation_fields
    ):
        raise ArtifactError("openai_evals_release_invalid_observation_fields")
    observations = set(observation_fields)
    path = plan["row_id_path"]
    if path.split(".", 1)[0] in observations:
        raise ArtifactError("openai_evals_release_row_identity_is_observation")
    cohort = {}
    for row in archive["output_items"]:
        item = row["datasource_item"]
        if item.get("input") is None:
            raise ArtifactError("openai_evals_release_requires_case_input")
        row_id = resolve_case_path(item, path)
        cohort[row_id] = _fingerprint(
            {key: value for key, value in item.items() if key not in observations}
        )
    definition = archive["evaluation"]
    return {
        "data_source_type": mode,
        "observation_fields": sorted(observations),
        "eval_id": definition["id"],
        "data_source_config_sha256": _fingerprint(definition.get("data_source_config")),
        "import_policy": {
            key: value
            for key, value in plan.items()
            if key not in {"source_sha256", "rows"}
        },
        "cohort": cohort,
    }
