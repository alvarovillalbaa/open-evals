"""Join pinned BFCL multi-turn sources with independent simulator captures."""

from __future__ import annotations

import json
from typing import Any

from open_evals_engine.artifacts import (
    PLAN_BYTES,
    PLAN_SCHEMA,
    ArtifactError,
    _fields,
    _identifier,
    encode_artifact,
    parse_artifact,
    read_matrix_plan,
    validate_json,
)
from open_evals_engine.bfcl import _case_ids, _digest, _pin, _read_file
from open_evals_engine.evaluators.bfcl_multiturn import read_multiturn_trace

BFCL_MULTITURN_PREPARE_BYTES = 4 * PLAN_BYTES
BFCL_MULTITURN_BIND_BYTES = 5 * PLAN_BYTES
_PREPARE_SCHEMA = "open-evals-bfcl-multi-turn-prepare-v1"
_SOURCE_SCHEMA = "open-evals-bfcl-multi-turn-cases-v1"
_CAPTURE_SCHEMA = "open-evals-bfcl-multi-turn-captures-v1"
_CATEGORIES = {
    "multi_turn_base",
    "multi_turn_long_context",
    "multi_turn_miss_func",
    "multi_turn_miss_param",
}
_QUESTION_FIELDS = {"id", "question", "initial_config", "path", "involved_classes"}
_QUESTION_OPTIONAL = frozenset({"excluded_function", "missed_function"})


def _category(value: Any) -> str:
    if not isinstance(value, str) or value not in _CATEGORIES:
        raise ArtifactError("unsupported_bfcl_multi_turn_category")
    return value


def _case(question: Any, calls: Any, row_id: str) -> None:
    question = _fields(
        question, _QUESTION_FIELDS, _QUESTION_FIELDS | _QUESTION_OPTIONAL
    )
    messages, classes = question["question"], question["involved_classes"]
    if (
        question["id"] != row_id
        or not isinstance(messages, list)
        or not 1 <= len(messages) <= 64
        or not isinstance(classes, list)
        or not 1 <= len(classes) <= 16
        or not all(
            isinstance(name, str) and name.isascii() and name.isalnum()
            for name in classes
        )
        or len(set(classes)) != len(classes)
        or not isinstance(question["initial_config"], dict)
        or not isinstance(question["path"], list)
        or not all(isinstance(path, str) for path in question["path"])
    ):
        raise ArtifactError("invalid_bfcl_multi_turn_case")
    if not isinstance(calls, list) or len(calls) != len(messages):
        raise ArtifactError("invalid_bfcl_multi_turn_reference_calls")
    for step in calls:
        if (
            not isinstance(step, list)
            or len(step) > 128
            or not all(isinstance(call, str) and bool(call) for call in step)
        ):
            raise ArtifactError("invalid_bfcl_multi_turn_reference_calls")
    for turn in messages:
        if not isinstance(turn, list) or len(turn) > 32:
            raise ArtifactError("invalid_bfcl_multi_turn_messages")
        for entry in turn:
            message = _fields(entry, {"role", "content"}, {"role", "content"})
            if message["role"] != "user" or not isinstance(message["content"], str):
                raise ArtifactError("invalid_bfcl_multi_turn_messages")


def _source_body(body: dict) -> bytes:
    try:
        validate_json(body)
        encoded = encode_artifact(body)
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc
    if len(encoded) + 128 > PLAN_BYTES:
        raise ArtifactError("bfcl_multi_turn_source_too_large")
    return encoded


def prepare_bfcl_multiturn(value: Any) -> dict:
    fields = {"schema", "category", "case_ids", "questions", "answers"}
    request = _fields(value, fields, fields)
    if request["schema"] != _PREPARE_SCHEMA:
        raise ArtifactError("invalid_bfcl_multi_turn_prepare_schema")
    category = _category(request["category"])
    ids = _case_ids(request["case_ids"])
    q_sha, questions = _read_file(
        request["questions"], category, _QUESTION_FIELDS, _QUESTION_OPTIONAL
    )
    a_sha, answers = _read_file(request["answers"], category, {"id", "ground_truth"})
    if questions.keys() != answers.keys() or not set(ids).issubset(questions):
        raise ArtifactError("bfcl_source_case_coverage_mismatch")
    rows = []
    for row_id in ids:
        question, calls = questions[row_id], answers[row_id]["ground_truth"]
        _case(question, calls, row_id)
        try:
            # Preserve simulator numbers and attribute order through JSON clients.
            question_json = json.dumps(
                question, ensure_ascii=False, allow_nan=False, separators=(",", ":")
            )
        except ValueError as exc:
            raise ArtifactError("invalid_bfcl_multi_turn_case") from exc
        rows.append(
            {"row_id": row_id, "question_json": question_json, "reference_calls": calls}
        )
    body = {
        "schema": _SOURCE_SCHEMA,
        "category": category,
        "questions_sha256": q_sha,
        "answers_sha256": a_sha,
        "rows": rows,
    }
    return {**body, "fingerprint": _digest(_source_body(body))}


def _prepared(value: Any, fingerprint: Any) -> tuple[dict, dict]:
    fields = {
        "schema",
        "category",
        "questions_sha256",
        "answers_sha256",
        "rows",
        "fingerprint",
    }
    source = _fields(value, fields, fields)
    category = _category(source["category"])
    _pin(source["questions_sha256"])
    _pin(source["answers_sha256"])
    body = {key: source[key] for key in fields - {"fingerprint"}}
    if (
        source["schema"] != _SOURCE_SCHEMA
        or not (
            source["fingerprint"] == _pin(fingerprint) == _digest(_source_body(body))
        )
        or not isinstance(source["rows"], list)
    ):
        raise ArtifactError("bfcl_multi_turn_source_pin_mismatch")
    row_fields = {"row_id", "question_json", "reference_calls"}
    rows = [_fields(row, row_fields, row_fields) for row in source["rows"]]
    _case_ids([row["row_id"] for row in rows])
    questions = {}
    for row in rows:
        row_id = row["row_id"]
        if not row_id.startswith(category + "_"):
            raise ArtifactError("invalid_bfcl_case_identity")
        if not isinstance(row["question_json"], str):
            raise ArtifactError("invalid_bfcl_multi_turn_case")
        question = parse_artifact(row["question_json"].encode("utf-8"), PLAN_BYTES)
        _case(question, row["reference_calls"], row_id)
        questions[row_id] = question
    return source, questions


def _capture(raw: Any, source: dict, environment: str, role: str) -> tuple[str, dict]:
    file_fields = {"text", "sha256"}
    file = _fields(raw, file_fields, file_fields)
    if not isinstance(file["text"], str):
        raise ArtifactError("invalid_bfcl_multi_turn_capture")
    try:
        encoded = file["text"].encode("utf-8")
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc
    digest = _pin(file["sha256"])
    if len(encoded) > PLAN_BYTES or _digest(encoded) != digest:
        raise ArtifactError("bfcl_multi_turn_capture_pin_mismatch")
    fields = {"schema", "role", "source_fingerprint", "environment_fingerprint", "rows"}
    capture = _fields(parse_artifact(encoded, PLAN_BYTES), fields, fields)
    if (
        capture["schema"] != _CAPTURE_SCHEMA
        or capture["role"] != role
        or capture["source_fingerprint"] != source["fingerprint"]
        or capture["environment_fingerprint"] != environment
        or not isinstance(capture["rows"], list)
        or len(capture["rows"]) != len(source["rows"])
    ):
        raise ArtifactError("bfcl_multi_turn_capture_contract_mismatch")
    rows = {}
    expected_ids = {row["row_id"] for row in source["rows"]}
    for raw_row in capture["rows"]:
        row = _fields(raw_row, {"row_id", "trace"}, {"row_id", "trace"})
        row_id = _identifier(row["row_id"])
        if row_id in rows or row_id not in expected_ids:
            raise ArtifactError("bfcl_multi_turn_capture_coverage_mismatch")
        try:
            read_multiturn_trace(row["trace"], allow_empty=role == "observed")
        except ValueError as exc:
            raise ArtifactError(str(exc)) from exc
        rows[row_id] = row["trace"]
    return digest, rows


def bfcl_multiturn_matrix(value: Any) -> dict:
    fields = {
        "source",
        "expected_fingerprint",
        "expected_environment_fingerprint",
        "reference_capture",
        "observed_capture",
        "dataset",
        "eval_set",
        "threshold",
    }
    request = _fields(value, fields, fields)
    source, questions = _prepared(request["source"], request["expected_fingerprint"])
    environment = _pin(request["expected_environment_fingerprint"])
    ref_sha, references = _capture(
        request["reference_capture"], source, environment, "reference"
    )
    obs_sha, observations = _capture(
        request["observed_capture"], source, environment, "observed"
    )
    rows = []
    for row in source["rows"]:
        row_id = row["row_id"]
        reference = references[row_id]
        question = questions[row_id]
        classes = question["involved_classes"]
        if len(row["reference_calls"]) != len(reference["turns"]):
            raise ArtifactError("bfcl_multi_turn_reference_capture_coverage_mismatch")
        for calls, turn in zip(row["reference_calls"], reference["turns"], strict=True):
            if (
                len(calls) != sum(map(len, turn["steps"]))
                or (calls and set(turn["state"]) != set(classes))
                or (not calls and turn["steps"] not in ([], [[]]))
            ):
                raise ArtifactError(
                    "bfcl_multi_turn_reference_capture_execution_mismatch"
                )
        rows.append(
            {
                "row_id": row_id,
                "input": {
                    "category": source["category"],
                    "messages": question["question"],
                    "involved_classes": classes,
                },
                "expected": reference,
                "output": observations[row_id],
                "metadata": {
                    "bfcl_source_fingerprint": source["fingerprint"],
                    "bfcl_environment_fingerprint": environment,
                    "bfcl_reference_capture_sha256": ref_sha,
                    "bfcl_observed_capture_sha256": obs_sha,
                },
            }
        )
    return read_matrix_plan(
        {
            "schema": PLAN_SCHEMA,
            "dataset_kind": "benchmark",
            "dataset": request["dataset"],
            "eval_set": request["eval_set"],
            "threshold": request["threshold"],
            "evaluators": [
                {
                    "name": "bfcl-multi-turn",
                    "metric_id": "bfcl_multi_turn_replay",
                    "threshold": 100,
                },
            ],
            "rows": rows,
        }
    )[0]
