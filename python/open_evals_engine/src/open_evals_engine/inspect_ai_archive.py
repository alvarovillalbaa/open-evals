"""Compare pinned Inspect AI text scores with a replayed Open Evals matrix."""

from __future__ import annotations

from hashlib import sha256
from typing import Any

from .artifacts import (
    PINNED_RECORD_SCHEMA,
    RECORD_BYTES,
    RECORD_SCHEMA,
    ArtifactError,
    _bounded_number,
    _fields,
    _fingerprint,
    _identifier,
    encode_artifact,
    validate_json,
    verify_record,
)
from .evaluators.registry import resolve_metric

PARITY_BYTES = 2 * RECORD_BYTES + 262_144
PLAN_SCHEMA = "open-evals-inspect-ai-parity-plan-v1"
REPORT_SCHEMA = "open-evals-inspect-ai-parity-report-v1"
_STRING_METRICS = {"text_equals", "text_contains"}
_TEXT_FIELDS = ("input", "output", "expected")
_BINARY_SCORES = {"C": 100, "I": 0}


def _object(value: Any) -> dict:
    if not isinstance(value, dict):
        raise ArtifactError("inspect_ai_expected_object")
    return value


def _bounded_json(value: Any) -> bytes:
    try:
        validate_json(value)
        raw = encode_artifact(value)
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc
    if len(raw) > RECORD_BYTES:
        raise ArtifactError("artifact_too_large")
    return raw


def _read_log(value: Any) -> tuple[dict, set[str], dict[str, dict]]:
    raw = _bounded_json(value)
    log = _object(value)
    if type(log.get("version")) is not int or log["version"] != 2:
        raise ArtifactError("inspect_ai_unsupported_log_version")
    if log.get("status") != "success" or log.get("error") is not None:
        raise ArtifactError("inspect_ai_log_not_complete")
    evaluation = _object(log.get("eval"))
    results = _object(log.get("results"))
    samples = log.get("samples")
    if (
        not isinstance(samples, list)
        or not 1 <= len(samples) <= 128
        or any(
            type(results.get(field)) is not int or results[field] != len(samples)
            for field in ("total_samples", "completed_samples")
        )
    ):
        raise ArtifactError("inspect_ai_sample_counts_mismatch")
    definitions = evaluation.get("scorers")
    if not isinstance(definitions, list) or not 1 <= len(definitions) <= 32:
        raise ArtifactError("inspect_ai_missing_scorer_definitions")
    names = {_identifier(_object(item).get("name")) for item in definitions}
    if len(names) != len(definitions):
        raise ArtifactError("inspect_ai_duplicate_scorer")

    rows = {}
    for item in samples:
        sample = _object(item)
        sample_id = sample.get("id")
        row_id = _identifier(str(sample_id) if type(sample_id) is int else sample_id)
        if row_id in rows:
            raise ArtifactError("inspect_ai_duplicate_sample")
        if (
            type(sample.get("epoch")) is not int
            or sample["epoch"] != 1
            or sample.get("error") is not None
            or sample.get("limit") is not None
        ):
            raise ArtifactError("inspect_ai_sample_not_complete")
        output = _object(sample.get("output"))
        projection = {
            "input": sample.get("input"),
            "output": output.get("completion"),
            "expected": sample.get("target"),
        }
        if any(not isinstance(text, str) for text in projection.values()):
            raise ArtifactError("inspect_ai_sample_requires_text")
        choices = output.get("choices")
        if not isinstance(choices, list) or len(choices) != 1:
            raise ArtifactError("inspect_ai_sample_requires_one_output")
        message = _object(_object(choices[0]).get("message"))
        if (
            message.get("role") != "assistant"
            or message.get("content") != projection["output"]
            or message.get("tool_calls")
        ):
            raise ArtifactError("inspect_ai_sample_requires_text")
        rows[row_id] = {**projection, "scores": _object(sample.get("scores"))}
    identity = {
        "log_fingerprint": sha256(raw).hexdigest(),
        "eval_id": _identifier(evaluation.get("eval_id")),
        "task": _identifier(evaluation.get("task")),
        "inspect_version": _identifier(
            _object(evaluation.get("packages")).get("inspect_ai")
        ),
        "scorers_fingerprint": _fingerprint(definitions),
        "samples": len(rows),
    }
    return identity, names, rows


def pin_inspect_ai_log(log: Any) -> dict:
    """Record the identity and grader definitions of a complete text log."""
    identity, _, _ = _read_log(log)
    return identity


def _score(value: Any, encoding: str) -> float | int:
    score = _object(value)
    if score.get("history"):
        raise ArtifactError("inspect_ai_edited_score")
    raw = score.get("value")
    if encoding == "unit_interval":
        return round(_bounded_number(raw, 0, 1) * 100, 4)
    if not isinstance(raw, str) or raw not in _BINARY_SCORES:
        raise ArtifactError("inspect_ai_invalid_binary_score")
    return _BINARY_SCORES[raw]


def read_inspect_ai_parity_plan(value: Any) -> dict:
    keys = {"schema", "inspect_log_fingerprint", "native_run_fingerprint", "scorers"}
    plan = _fields(value, keys, keys)
    if plan["schema"] != PLAN_SCHEMA:
        raise ArtifactError("inspect_ai_unsupported_parity_plan")
    return plan


def compare_inspect_ai(value: Any) -> dict:
    """Replay the native run and compare every bound score on identical text."""
    fields = {"plan", "inspect_log", "native_run"}
    request = _fields(value, fields, fields)
    plan = read_inspect_ai_parity_plan(request["plan"])
    inspect, registered_names, observed_rows = _read_log(request["inspect_log"])
    if inspect["log_fingerprint"] != plan["inspect_log_fingerprint"]:
        raise ArtifactError("inspect_ai_log_pin_mismatch")
    native = _object(request["native_run"])
    if native.get("schema") not in (RECORD_SCHEMA, PINNED_RECORD_SCHEMA):
        raise ArtifactError("inspect_ai_requires_complete_native_matrix")
    verified = verify_record(native)
    if verified["fingerprint"] != plan["native_run_fingerprint"]:
        raise ArtifactError("inspect_ai_native_pin_mismatch")

    native_plan = native["plan"]
    evaluators = {item["name"]: item for item in native_plan["evaluators"]}
    bindings = _fields(plan["scorers"], set(evaluators), set(evaluators))
    bound_names = set()
    for evaluator, config in evaluators.items():
        metric = config["metric_id"]
        if metric not in _STRING_METRICS and resolve_metric(metric).family != "lexical":
            raise ArtifactError("inspect_ai_requires_native_text_metrics")
        params = config.get("params", {})
        if params.get("reference", "$expected") != "$expected" or any(
            isinstance(param, str) and param.startswith("$") and param != "$expected"
            for param in params.values()
        ):
            raise ArtifactError("inspect_ai_requires_text_metric_bindings")
        binding = _fields(
            bindings[evaluator], {"name", "encoding"}, {"name", "encoding"}
        )
        name = _identifier(binding["name"])
        if (
            name not in registered_names
            or name in bound_names
            or binding["encoding"] not in ("binary", "unit_interval")
        ):
            raise ArtifactError("inspect_ai_scorer_binding_mismatch")
        bound_names.add(name)

    native_rows = native_plan["rows"]
    if observed_rows.keys() != {row["row_id"] for row in native_rows}:
        raise ArtifactError("inspect_ai_sample_membership_mismatch")
    scores = {
        (result["row_id"], result["evaluator_name"]): result
        for result in native["results"]
    }
    comparisons = []
    for row in native_rows:
        row_id = row["row_id"]
        observed = observed_rows[row_id]
        if any(row.get(field) != observed[field] for field in _TEXT_FIELDS):
            raise ArtifactError("inspect_ai_sample_evidence_mismatch")
        for evaluator in evaluators:
            binding = bindings[evaluator]
            result = scores.get((row_id, evaluator))
            if result is None or type(result["passed"]) is not bool:
                raise ArtifactError("inspect_ai_missing_native_score")
            native_score = _bounded_number(result["value"], 0, 100)
            inspect_score = _score(
                observed["scores"].get(binding["name"]), binding["encoding"]
            )
            comparisons.append(
                {
                    "row_id": row_id,
                    "evaluator": evaluator,
                    "native_score": native_score,
                    "inspect_score": inspect_score,
                    "matches": native_score == inspect_score,
                }
            )
    disagreements = sum(not item["matches"] for item in comparisons)
    report = {
        "schema": REPORT_SCHEMA,
        "plan": plan,
        "inspect": inspect,
        "native_decision": verified["decision"],
        "comparisons": comparisons,
        "disagreements": disagreements,
        "decision": "fail" if disagreements else "pass",
    }
    return {**report, "fingerprint": _fingerprint(report)}


def verify_inspect_ai_parity(value: Any) -> dict:
    """Replay a comparison against both original archives and its retained pin."""
    fields = {"record", "expected_record_fingerprint", "inspect_log", "native_run"}
    request = _fields(value, fields, fields)
    record = _object(request["record"])
    rebuilt = compare_inspect_ai(
        {
            "plan": record.get("plan"),
            "inspect_log": request["inspect_log"],
            "native_run": request["native_run"],
        }
    )
    if rebuilt["fingerprint"] != request[
        "expected_record_fingerprint"
    ] or encode_artifact(rebuilt) != _bounded_json(record):
        raise ArtifactError("inspect_ai_parity_replay_mismatch")
    return {
        "verified": True,
        "fingerprint": rebuilt["fingerprint"],
        "decision": rebuilt["decision"],
    }
