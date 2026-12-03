"""Portable deterministic evaluation and verification of saved run records."""

from __future__ import annotations

import hashlib
import json
import math
import re
from dataclasses import asdict, fields, replace
from typing import Any

from open_evals_engine import __version__
from open_evals_engine.aggregation import (
    evaluate_dataset_gate,
    evaluate_eval_set_gate,
    evaluate_evaluator_gate,
    evaluate_row_gates,
)
from open_evals_engine.aggregation.reporting import (
    count_inconclusive_rows,
    render_evaluation_report,
    result_status_for_agent_decision,
)
from open_evals_engine.batching import EvalStopPolicy, RowBatchProgress
from open_evals_engine.contracts import (
    EvalCase,
    EvalSetContract,
    EvalThreshold,
    MetricResult,
    MetricSpec,
    bind_params,
)
from open_evals_engine.contracts.units import EvaluationUnitError
from open_evals_engine.evaluators.benchmarks import require_gsm8k_reference
from open_evals_engine.evaluators.bfcl import read_bfcl_case
from open_evals_engine.evaluators.bfcl_agentic import read_agentic_reference
from open_evals_engine.evaluators.bfcl_multiturn import read_multiturn_trace
from open_evals_engine.evaluators.execution import is_core_executable
from open_evals_engine.evaluators.registry import resolve_metric
from open_evals_engine.matrix import evaluate_core_metrics, metrics_for_case
from open_evals_engine.matrix_spans import matrix_span_tools, read_matrix_span

PLAN_BYTES = 1_048_576
RECORD_BYTES = 4_194_304
PLAN_SCHEMA = "open-evals-engine-plan-v1"
RECORD_SCHEMA = "open-evals-engine-run-v1"
PINNED_PLAN_SCHEMA = "open-evals-engine-plan-v2"
PINNED_RECORD_SCHEMA = "open-evals-engine-run-v2"
BATCHED_PLAN_SCHEMA = "open-evals-engine-batched-plan-v1"
BATCHED_RECORD_SCHEMA = "open-evals-engine-batched-run-v1"
SPAN_PLAN_SCHEMA = "open-evals-engine-span-plan-v1"
SPAN_RECORD_SCHEMA = "open-evals-engine-span-run-v1"
EVALUATORS_SCHEMA = "open-evals-engine-evaluators-v1"
_DATASET_KINDS = {
    "golden",
    "synthetic_seed",
    "adversarial",
    "regression_bug",
    "calibration",
    "benchmark",
}
_IDENTIFIER = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}")
_CASE_PATH = re.compile(
    r"[a-zA-Z0-9-]+(?:_[a-zA-Z0-9-]+)*(?:\.[a-zA-Z0-9-]+(?:_[a-zA-Z0-9-]+)*)*"
)


class ArtifactError(ValueError):
    """An input or saved run does not satisfy its declared contract."""


def require_bfcl_case(question: Any, reference: Any) -> tuple[str, dict, list]:
    try:
        return read_bfcl_case(question, reference)
    except ValueError as exc:
        raise ArtifactError(str(exc)) from exc


def _unique_properties(items: list[tuple[str, Any]]) -> dict[str, Any]:
    obj = dict(items)
    if len(obj) != len(items):
        raise ArtifactError("duplicate_json_property")
    return obj


def _invalid_constant(_value: str) -> None:
    raise ArtifactError("invalid_json_number")


def validate_json(value: Any, depth: int = 0, *, max_depth: int = 32) -> None:
    if depth > max_depth:
        raise ArtifactError("json_depth_exceeded")
    if isinstance(value, dict):
        for key, item in value.items():
            if not isinstance(key, str):
                raise ArtifactError("invalid_json_property")
            validate_json(key, depth + 1, max_depth=max_depth)
            validate_json(item, depth + 1, max_depth=max_depth)
    elif isinstance(value, list):
        for item in value:
            validate_json(item, depth + 1, max_depth=max_depth)
    elif isinstance(value, str):
        value.encode("utf-8", errors="strict")
    elif type(value) is int and abs(value) > 9_007_199_254_740_991:
        raise ArtifactError("invalid_json_number")
    elif type(value) is float and not math.isfinite(value):
        raise ArtifactError("invalid_json_number")
    elif value is not None and type(value) not in {int, float, bool}:
        raise ArtifactError("invalid_json_type")


def parse_artifact(raw: bytes, maximum: int) -> Any:
    if len(raw) > maximum:
        raise ArtifactError("artifact_too_large")
    try:
        return json.loads(
            raw.decode("utf-8"),
            object_pairs_hook=_unique_properties,
            parse_constant=_invalid_constant,
        )
    except ArtifactError:
        raise
    except (ValueError, RecursionError) as exc:
        raise ArtifactError("invalid_json") from exc


def _normalize_numbers(value: Any) -> Any:
    if isinstance(value, dict):
        return {key: _normalize_numbers(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_normalize_numbers(item) for item in value]
    if (
        type(value) is float
        and value.is_integer()
        and abs(value) <= 9_007_199_254_740_991
    ):
        return int(value)
    return value


def encode_artifact(value: Any) -> bytes:
    return json.dumps(
        _normalize_numbers(value),
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    ).encode("utf-8")


def _fingerprint(value: Any) -> str:
    return hashlib.sha256(encode_artifact(value)).hexdigest()


def _fields(value: Any, required: set[str], allowed: set[str]) -> dict[str, Any]:
    if not isinstance(value, dict) or not required <= value.keys() <= allowed:
        raise ArtifactError("invalid_artifact_fields")
    return value


def _identifier(value: Any) -> str:
    if not isinstance(value, str) or not _IDENTIFIER.fullmatch(value):
        raise ArtifactError("invalid_artifact_identifier")
    return value


def _bounded_number(value: Any, low: float, high: float) -> float:
    if type(value) not in {int, float} or not low <= value <= high:
        raise ArtifactError("invalid_metric_threshold_or_weight")
    return float(value)


def _case_path(value: Any) -> str:
    if (
        not isinstance(value, str)
        or len(value) > 256
        or not _CASE_PATH.fullmatch(value)
    ):
        raise ArtifactError("invalid_case_path")
    return value


def _evaluator(value: Any) -> MetricSpec:
    required = {"name", "metric_id", "threshold"}
    item = _fields(
        value,
        required,
        required
        | {
            "params",
            "weight",
            "critical",
            "hard_fail_below",
            "applies_when",
        },
    )
    name, metric_id = _identifier(item["name"]), _identifier(item["metric_id"])
    if not is_core_executable(metric_id):
        raise ArtifactError("metric_requires_external_runner")
    critical = item.get("critical", False)
    params, applies_when = item.get("params", {}), item.get("applies_when", [])
    if (
        type(critical) is not bool
        or not isinstance(params, dict)
        or not isinstance(applies_when, list)
    ):
        raise ArtifactError("invalid_evaluator_options")
    if metric_id == "gsm8k_exact_match" and params:
        raise ArtifactError("gsm8k_reference_override_forbidden")
    if metric_id in {"bfcl_python_calls", "bfcl_multi_turn_replay", "bfcl_agentic_last_answer"} and params:
        raise ArtifactError("bfcl_reference_override_forbidden")
    for param in params.values():
        if isinstance(param, str) and param.startswith("$"):
            _case_path(param[1:])
    floor = (
        _bounded_number(item["hard_fail_below"], 0, 100)
        if "hard_fail_below" in item
        else None
    )
    threshold = EvalThreshold(
        name,
        _bounded_number(item["threshold"], 0, 100),
        weight=_bounded_number(item.get("weight", 1), 0.001, 1000),
        hard_fail_below=floor,
    )
    return MetricSpec(
        name,
        metric_id,
        thresholds=(threshold,),
        params=params,
        criticality="critical" if critical else "standard",
        applies_when=tuple(_case_path(path) for path in applies_when),
        require_applicable=critical,
    )


def _evaluator_specs(values: Any) -> tuple[MetricSpec, ...]:
    if not isinstance(values, list) or not 1 <= len(values) <= 32:
        raise ArtifactError("matrix_size_outside_limits")
    specs = tuple(_evaluator(item) for item in values)
    if len({spec.name for spec in specs}) != len(specs):
        raise ArtifactError("duplicate_evaluator_or_row_identity")
    return specs


def _implementation_pins(specs: tuple[MetricSpec, ...]) -> list[dict[str, Any]]:
    pins = []
    for spec in specs:
        identity = resolve_metric(spec.metric_id)
        pins.append(
            {
                "name": spec.name,
                "metric_id": spec.metric_id,
                "implementation_id": identity.implementation_id,
                "version": identity.version,
            }
        )
    return pins


def validate_evaluators(value: Any) -> dict[str, Any]:
    """Validate saved evaluator definitions without loading case evidence."""
    try:
        validate_json(value)
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc
    request = _fields(value, {"evaluators"}, {"evaluators"})
    specs = _evaluator_specs(request["evaluators"])
    return {
        "schema": EVALUATORS_SCHEMA,
        "engine_version": __version__,
        "implementations": _implementation_pins(specs),
    }


def _validate_eval_set_pin(value: Any, specs: tuple[MetricSpec, ...]) -> None:
    fields = {"set_id", "version_id", "fingerprint", "implementations"}
    pin = _fields(value, fields, fields)
    _identifier(pin["set_id"])
    _identifier(pin["version_id"])
    if not isinstance(pin["fingerprint"], str) or not re.fullmatch(
        "[0-9a-f]{64}", pin["fingerprint"]
    ):
        raise ArtifactError("invalid_eval_set_pin")
    if encode_artifact(pin["implementations"]) != encode_artifact(
        _implementation_pins(specs)
    ):
        raise ArtifactError("evaluator_implementation_mismatch")


def read_matrix_case(value: Any, evaluator_names: set[str] | None = None) -> EvalCase:
    required = {"row_id", "input", "output"}
    item = _fields(
        value,
        required,
        required
        | {"expected", "history", "context", "trace", "metadata", "observation_provenance"},
    )
    row_id = _identifier(item["row_id"])
    metadata, trace, history = (
        item.get("metadata", {}),
        item.get("trace", []),
        item.get("history", []),
    )
    if (
        not isinstance(metadata, dict)
        or "row_id" in metadata
        or not isinstance(item.get("observation_provenance", {}), dict)
        or not isinstance(trace, list)
        or not isinstance(history, list)
    ):
        raise ArtifactError("invalid_case_properties")
    names = metadata.get("evaluator_names", [])
    if not isinstance(names, list):
        raise ArtifactError("invalid_case_evaluator_names")
    for name in names:
        identifier = _identifier(name)
        if evaluator_names is not None and identifier not in evaluator_names:
            raise ArtifactError("invalid_case_evaluator_names")
    return EvalCase(
        input=item["input"],
        output=item["output"],
        expected=item.get("expected"),
        context=item.get("context"),
        history=history,
        trace=trace,
        metadata={**metadata, "row_id": row_id},
    )


def read_matrix_plan(
    value: Any, *, reviewed_snapshot: bool = False
) -> tuple[dict[str, Any], tuple[MetricSpec, ...], list[EvalCase]]:
    """Read the normalized matrix, validating it without scoring evidence."""
    try:
        validate_json(value)
        raw = encode_artifact(value)
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc
    if len(raw) > PLAN_BYTES:
        raise ArtifactError("artifact_too_large")
    required = {
        "schema",
        "dataset",
        "dataset_kind",
        "eval_set",
        "threshold",
        "rows",
        "evaluators",
    }
    normalized = json.loads(raw)
    schema = normalized.get("schema") if isinstance(normalized, dict) else None
    optional = set()
    if schema == PINNED_PLAN_SCHEMA:
        required.add("eval_set_version")
    elif schema == BATCHED_PLAN_SCHEMA:
        required.add("stop_policy")
        optional.add("eval_set_version")
    elif schema == SPAN_PLAN_SCHEMA:
        required.add("unit")
        optional.add("eval_set_version")
    elif schema != PLAN_SCHEMA:
        raise ArtifactError("unsupported_plan_schema")
    plan = _fields(normalized, required, required | optional)
    rows, evaluators = plan["rows"], plan["evaluators"]
    if (
        not isinstance(rows, list)
        or not 1 <= len(rows) <= 128
        or not isinstance(evaluators, list)
        or not 1 <= len(evaluators) <= 32
        or len(rows) * len(evaluators) > 512
    ):
        raise ArtifactError("matrix_size_outside_limits")
    _identifier(plan["dataset"])
    _identifier(plan["eval_set"])
    dataset_kind = _identifier(plan["dataset_kind"])
    if dataset_kind not in _DATASET_KINDS and not (
        reviewed_snapshot and dataset_kind == "real_world_snapshot"
    ):
        raise ArtifactError("unsupported_dataset_kind")
    specs = _evaluator_specs(evaluators)
    if "eval_set_version" in plan:
        _validate_eval_set_pin(plan["eval_set_version"], specs)
    names = {item.name for item in specs}
    cases = [read_matrix_case(item, names) for item in rows]
    if len({row.row_id for row in cases}) != len(cases):
        raise ArtifactError("duplicate_evaluator_or_row_identity")
    if schema == SPAN_PLAN_SCHEMA:
        for spec in specs:
            if resolve_metric(spec.metric_id).family != "trace":
                raise ArtifactError("matrix_span_requires_trace_metrics")
            if spec.params.get("trace", "$trace") != "$trace":
                raise ArtifactError("matrix_span_trace_override_forbidden")
        try:
            selector = read_matrix_span(plan["unit"])
            cases = [
                replace(case, trace=matrix_span_tools(selector, case.trace))
                for case in cases
            ]
        except EvaluationUnitError as exc:
            raise ArtifactError(str(exc)) from exc
    # ROUGE-N builds a tuple for every n-gram. Bound the width after binding,
    # since a row can supply the option just as a plan can.
    for spec in specs:
        if spec.metric_id == "rouge_n":
            for case in cases:
                width = bind_params(spec.params, case.to_vars()).get("n", 1)
                if type(width) is not int or not 1 <= width <= 32:
                    raise ArtifactError("invalid_rouge_ngram_width")
        elif spec.metric_id == "gsm8k_exact_match":
            for case in cases:
                if metrics_for_case((spec,), case.to_vars()):
                    try:
                        require_gsm8k_reference(case.expected)
                    except ValueError as exc:
                        raise ArtifactError("invalid_gsm8k_reference") from exc
        elif spec.metric_id == "bfcl_python_calls":
            for case in cases:
                if metrics_for_case((spec,), case.to_vars()):
                    require_bfcl_case(case.input, case.expected)
        elif spec.metric_id == "bfcl_multi_turn_replay":
            for case in cases:
                if metrics_for_case((spec,), case.to_vars()):
                    try:
                        read_multiturn_trace(case.expected)
                    except ValueError as exc:
                        raise ArtifactError(str(exc)) from exc
        elif spec.metric_id == "bfcl_agentic_last_answer":
            for case in cases:
                if metrics_for_case((spec,), case.to_vars()):
                    try:
                        read_agentic_reference(case.expected)
                    except ValueError as exc:
                        raise ArtifactError(str(exc)) from exc
    _bounded_number(plan["threshold"], 0, 100)
    if schema == BATCHED_PLAN_SCHEMA:
        _batch_policy(plan["stop_policy"])
    return plan, specs, cases


def _batch_policy(value: Any) -> EvalStopPolicy:
    allowed = {item.name for item in fields(EvalStopPolicy)}
    policy = EvalStopPolicy(**_fields(value, set(), allowed))
    try:
        policy.validate()
    except ValueError as exc:
        raise ArtifactError("invalid_batch_stop_policy") from exc
    return policy


def execute_plan(value: Any) -> dict[str, Any]:
    """Execute the declared row/evaluator matrix and seal its plan and results."""
    return _execute_matrix(*read_matrix_plan(value))


def _execute_matrix(
    plan: dict[str, Any], specs: tuple[MetricSpec, ...], cases: list[EvalCase]
) -> dict[str, Any]:
    eval_set = _matrix_eval_set(plan, specs)
    progress = None
    trace_spans = None
    if plan["schema"] == SPAN_PLAN_SCHEMA:
        trace_spans = [
            {
                "row_id": row["row_id"],
                "source_trace_fingerprint": _fingerprint(row["trace"]),
                "tool_event_ids": [event["id"] for event in case.trace],
            }
            for row, case in zip(plan["rows"], cases, strict=True)
        ]
    if plan["schema"] == BATCHED_PLAN_SCHEMA:
        results, progress = _execute_batches(plan, eval_set, cases)
    else:
        results, _assertions = evaluate_core_metrics(
            evaluators=specs,
            pairs=cases,
            dataset_name=plan["dataset"],
            dataset_kind=plan["dataset_kind"],
        )
    return _seal_matrix(plan, eval_set, results, progress, trace_spans=trace_spans)


def _matrix_eval_set(
    plan: dict[str, Any], specs: tuple[MetricSpec, ...]
) -> EvalSetContract:
    return EvalSetContract(
        plan["eval_set"],
        target_slug="provided_output",
        evaluators=specs,
        eval_set_threshold=EvalThreshold("eval_set", float(plan["threshold"])),
    )


def _seal_matrix(
    plan: dict[str, Any],
    eval_set: EvalSetContract,
    results: list[MetricResult],
    progress: RowBatchProgress | None,
    *,
    trace_spans: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    rows = plan["rows"]
    row_ids = [row["row_id"] for row in rows]
    batch_evidence = {}
    if progress is not None:
        batch_evidence = {
            "batch_progress": progress.to_dict(),
            "executed_row_ids": row_ids[: progress.observed_rows],
            "unexecuted_row_ids": row_ids[progress.observed_rows :],
        }
        row_ids = batch_evidence["executed_row_ids"]
    summary = summarize_matrix(eval_set, row_ids, results, plan["dataset"])
    if progress is not None and (
        not progress.complete or progress.stop_reason is not None
    ):
        summary["decision"] = "hard_fail"
    record = {
        "schema": {
            PLAN_SCHEMA: RECORD_SCHEMA,
            PINNED_PLAN_SCHEMA: PINNED_RECORD_SCHEMA,
            BATCHED_PLAN_SCHEMA: BATCHED_RECORD_SCHEMA,
            SPAN_PLAN_SCHEMA: SPAN_RECORD_SCHEMA,
        }[plan["schema"]],
        "engine_version": __version__,
        "plan": plan,
        "plan_fingerprint": _fingerprint(plan),
        "sample_manifest": [
            {"row_id": row["row_id"], "fingerprint": _fingerprint(row)} for row in rows
        ],
        "results": [asdict(result) for result in results],
        **summary,
        **batch_evidence,
    }
    if trace_spans is not None:
        record["trace_spans"] = trace_spans
    sealed = {**record, "fingerprint": _fingerprint(record)}
    if len(encode_artifact(sealed)) >= RECORD_BYTES:
        raise ArtifactError("artifact_too_large")
    return sealed


def _execute_batches(
    plan: dict[str, Any], eval_set: EvalSetContract, cases: list[EvalCase]
) -> tuple[list[MetricResult], RowBatchProgress]:
    policy = _batch_policy(plan["stop_policy"])
    progress = policy.start(total_rows=len(cases), threshold=plan["threshold"])
    results = []
    for offset in range(0, len(cases), policy.batch_size):
        if not progress.can_continue:
            break
        batch = cases[offset : offset + policy.batch_size]
        measurements, progress = _run_native_batch(plan, eval_set, batch, progress)
        results.extend(measurements)
    return results, progress


def _run_native_batch(
    plan: dict[str, Any],
    eval_set: EvalSetContract,
    batch: list[EvalCase],
    progress: RowBatchProgress,
) -> tuple[list[MetricResult], RowBatchProgress]:
    measurements, _assertions = evaluate_core_metrics(
        evaluators=eval_set.evaluators,
        pairs=batch,
        dataset_name=plan["dataset"],
        dataset_kind=plan["dataset_kind"],
    )
    return measurements, _record_native_batch(
        plan, eval_set, measurements, len(batch), progress
    )


def _record_native_batch(
    plan: dict[str, Any],
    eval_set: EvalSetContract,
    measurements: list[MetricResult],
    row_count: int,
    progress: RowBatchProgress,
) -> RowBatchProgress:
    gates = evaluate_row_gates(eval_set, measurements, dataset_name=plan["dataset"])
    return progress.record_batch(
        row_count=row_count,
        passed_rows=gates["passed_rows"],
        usage_available=True,
    )


def summarize_matrix(
    eval_set: EvalSetContract,
    row_ids: list[str],
    results: list[MetricResult],
    dataset: str,
) -> dict[str, Any]:
    """Apply the same gates to native and imported metric results."""
    unusable = [
        {"row_id": item.row_id, "evaluator": item.evaluator_name}
        for item in results
        if item.passed is None
    ]
    row_gate = evaluate_row_gates(eval_set, results, dataset_name=dataset)
    uncovered = sorted(set(row_ids) - {row["row_id"] for row in row_gate["rows"]})
    item_gates = [
        evaluate_evaluator_gate(
            spec, (result for result in results if result.evaluator_name == spec.name)
        )
        for spec in eval_set.evaluators
    ]
    set_gate = evaluate_eval_set_gate(eval_set, item_gates)
    dataset_gate = evaluate_dataset_gate(
        eval_set,
        results,
        dataset_name=dataset,
        pass_rate_threshold=eval_set.eval_set_threshold.value,
    )
    decisions = {set_gate.final_decision, dataset_gate.final_decision}
    decision = (
        "hard_fail"
        if unusable or uncovered or "hard_fail" in decisions
        else ("soft_fail" if "soft_fail" in decisions else "pass")
    )
    return {
        "gates": {
            "rows": row_gate,
            "evaluators": [asdict(gate) for gate in item_gates],
            "dataset": asdict(dataset_gate),
            "eval_set": asdict(set_gate),
        },
        "unusable_metrics": unusable,
        "uncovered_rows": uncovered,
        "decision": decision,
    }


def verify_record(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict) or value.get("schema") not in (
        RECORD_SCHEMA,
        PINNED_RECORD_SCHEMA,
        BATCHED_RECORD_SCHEMA,
        SPAN_RECORD_SCHEMA,
    ):
        raise ArtifactError("unsupported_record_schema")
    if value.get("engine_version") != __version__:
        raise ArtifactError("record_engine_version_mismatch")
    try:
        validate_json(value)
        raw = encode_artifact(value)
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc
    if len(raw) > RECORD_BYTES:
        raise ArtifactError("artifact_too_large")
    progress = value.get("batch_progress")
    stop = progress.get("stop_reason") if isinstance(progress, dict) else None
    if (
        value["schema"] == BATCHED_RECORD_SCHEMA
        and isinstance(stop, dict)
        and stop.get("type") == "cancelled"
    ):
        from .batch_checkpoints import replay_cancelled_matrix

        replayed = replay_cancelled_matrix(
            value.get("plan"), progress.get("batch_count"), stop
        )
    else:
        replayed = execute_plan(value.get("plan"))
    if encode_artifact(replayed) != raw:
        raise ArtifactError("record_replay_mismatch")
    return {
        "verified": True,
        "fingerprint": replayed["fingerprint"],
        "decision": replayed["decision"],
    }


def report_record(record: Any) -> dict[str, Any]:
    """Replay a saved matrix and render its aggregate findings."""
    receipt = verify_record(record)
    decision = receipt["decision"]
    progress = record.get("batch_progress", {})
    stop = progress.get("stop_reason") or {}
    cancelled = stop.get("type") == "cancelled"
    status = "cancelled" if cancelled else result_status_for_agent_decision(decision)
    action = "block" if decision == "hard_fail" and not cancelled else "review"
    markdown = render_evaluation_report(
        {
            "evaluation_run_id": receipt["fingerprint"],
            "target_slug": record["plan"]["eval_set"],
            "status": status,
            "final_report": {
                "final_decision": decision,
                "recommended_action": action,
                "inconclusive_count": count_inconclusive_rows(record["gates"]["rows"]),
            },
            "agent_gate": {"score": record["gates"]["eval_set"]["score"]},
            "executed_row_ids": record.get("executed_row_ids", record["sample_manifest"]),
        },
        target_label="Eval set",
        row_evidence_note="Detailed evidence remains in the sealed evaluation artifact.",
    )
    return {
        "schema": "open-evals-engine-run-report-v1",
        "source_fingerprint": receipt["fingerprint"],
        "markdown": markdown,
    }
