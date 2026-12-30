"""Join pinned BFCL files and bind observed calls to frozen benchmark rows."""

from __future__ import annotations

import hashlib
import re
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
    require_bfcl_case,
)
from open_evals_engine.evaluators.bfcl import (
    BFCL_CATEGORIES,
    BFCL_INPUT_SCHEMA,
    BFCL_REFERENCE_SCHEMA,
    BFCL_RELEVANCE,
)

BFCL_PREPARE_BYTES = 16 * 1024 * 1024
BFCL_BIND_BYTES = 2 * PLAN_BYTES + 8192
_PREPARE_SCHEMA = "open-evals-bfcl-prepare-v1"
_DATASET_SCHEMA = "open-evals-bfcl-rows-v1"
_MATRIX_LIMIT = 128
_ROW_FIELDS = {"row_id", "input", "expected"}


def _digest(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def _pin(value: object) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]{64}", value):
        raise ArtifactError("invalid_bfcl_pin")
    return value


def _category(value: object) -> str:
    if not isinstance(value, str) or value not in BFCL_CATEGORIES:
        raise ArtifactError("unsupported_bfcl_category")
    return value


def _read_file(
    value: Any, category: str, keys: set[str], optional: frozenset[str] = frozenset()
) -> tuple[str, dict]:
    source = _fields(value, {"sha256", "text"}, {"sha256", "text"})
    sha = _pin(source["sha256"])
    if not isinstance(source["text"], str):
        raise ArtifactError("invalid_bfcl_source_file")
    try:
        raw = source["text"].encode("utf-8")
    except UnicodeError as exc:
        raise ArtifactError("invalid_bfcl_source_file") from exc
    if not 1 <= len(raw) <= 12 * 1024 * 1024 or _digest(raw) != sha:
        raise ArtifactError("bfcl_source_pin_mismatch")
    entries = {}
    for line in raw.split(b"\n"):
        if not line.strip():
            continue
        row = _fields(parse_artifact(line, PLAN_BYTES), keys, keys | optional)
        row_id = _identifier(row["id"])
        if (
            row_id in entries
            or not row_id.startswith(category + "_")
            or len(entries) >= 5000
        ):
            raise ArtifactError("invalid_bfcl_case_identity")
        entries[row_id] = row
    return sha, entries


def _case_ids(value: Any) -> list[str]:
    if not isinstance(value, list) or not 1 <= len(value) <= _MATRIX_LIMIT:
        raise ArtifactError("invalid_bfcl_case_selection")
    ids = [_identifier(item) for item in value]
    if len(set(ids)) != len(ids):
        raise ArtifactError("invalid_bfcl_case_selection")
    return ids


def prepare_bfcl(value: Any) -> dict:
    fields = {"schema", "category", "case_ids", "questions", "answers"}
    request = _fields(value, fields, fields)
    if request["schema"] != _PREPARE_SCHEMA:
        raise ArtifactError("invalid_bfcl_prepare_schema")
    category = _category(request["category"])
    ids = _case_ids(request["case_ids"])
    questions_sha256, questions = _read_file(
        request["questions"], category, {"id", "question", "function"}
    )
    answers_sha256, answers = None, {}
    if category in BFCL_RELEVANCE:
        if request["answers"] is not None:
            raise ArtifactError("bfcl_relevance_does_not_use_answer_file")
    else:
        answers_sha256, answers = _read_file(
            request["answers"], category, {"id", "ground_truth"}
        )
        if questions.keys() != answers.keys():
            raise ArtifactError("bfcl_source_case_coverage_mismatch")
    if not set(ids).issubset(questions):
        raise ArtifactError("bfcl_source_case_coverage_mismatch")

    rows = []
    for row_id in ids:
        question = questions[row_id]
        turns = question["question"]
        if not isinstance(turns, list) or len(turns) != 1:
            raise ArtifactError("invalid_bfcl_turn_count")
        model_input = {
            "schema": BFCL_INPUT_SCHEMA,
            "messages": turns[0],
            "tools": question["function"],
        }
        reference = {
            "schema": BFCL_REFERENCE_SCHEMA,
            "category": category,
            "ground_truth": []
            if answers_sha256 is None
            else answers[row_id]["ground_truth"],
        }
        require_bfcl_case(model_input, reference)
        rows.append({"row_id": row_id, "input": model_input, "expected": reference})
    body = {
        "schema": _DATASET_SCHEMA,
        "category": category,
        "questions_sha256": questions_sha256,
        "answers_sha256": answers_sha256,
        "rows": rows,
    }
    encoded = encode_artifact(body)
    if len(encoded) + 128 > PLAN_BYTES:
        raise ArtifactError("bfcl_prepared_rows_too_large")
    return {**body, "fingerprint": _digest(encoded)}


def _read_prepared(raw: Any, expected_fingerprint: Any) -> dict:
    fields = {
        "schema",
        "category",
        "questions_sha256",
        "answers_sha256",
        "rows",
        "fingerprint",
    }
    source = _fields(raw, fields, fields)
    category = _category(source["category"])
    _pin(source["questions_sha256"])
    if category in BFCL_RELEVANCE:
        if source["answers_sha256"] is not None:
            raise ArtifactError("bfcl_relevance_does_not_use_answer_file")
    else:
        _pin(source["answers_sha256"])
    encoded = encode_artifact(
        {key: val for key, val in source.items() if key != "fingerprint"}
    )
    if (
        source["schema"] != _DATASET_SCHEMA
        or len(encoded) + 128 > PLAN_BYTES
        or not (source["fingerprint"] == _pin(expected_fingerprint) == _digest(encoded))
    ):
        raise ArtifactError("bfcl_prepared_pin_mismatch")
    if not isinstance(source["rows"], list):
        raise ArtifactError("invalid_bfcl_rows")
    rows = [_fields(row, _ROW_FIELDS, _ROW_FIELDS) for row in source["rows"]]
    for row_id in _case_ids([row["row_id"] for row in rows]):
        if not row_id.startswith(category + "_"):
            raise ArtifactError("invalid_bfcl_case_identity")
    for row in rows:
        row_category, _, _ = require_bfcl_case(row["input"], row["expected"])
        if row_category != category:
            raise ArtifactError("bfcl_source_category_mismatch")
    return source


def bfcl_inputs(value: Any) -> dict:
    fields = {"source", "expected_fingerprint"}
    request = _fields(value, fields, fields)
    source = _read_prepared(request["source"], request["expected_fingerprint"])
    return {
        "schema": "open-evals-bfcl-inputs-v1",
        "source_fingerprint": source["fingerprint"],
        "rows": [
            {"row_id": row["row_id"], "input": row["input"]} for row in source["rows"]
        ],
    }


def bfcl_matrix(value: Any) -> dict:
    fields = {
        "source",
        "expected_fingerprint",
        "dataset",
        "eval_set",
        "threshold",
        "outputs",
    }
    request = _fields(value, fields, fields)
    source = _read_prepared(request["source"], request["expected_fingerprint"])
    observed = request["outputs"]
    if not isinstance(observed, list) or len(observed) != len(source["rows"]):
        raise ArtifactError("bfcl_output_coverage_mismatch")
    observations = [
        _fields(item, {"row_id", "output"}, {"row_id", "output"}) for item in observed
    ]
    outputs = {_identifier(item["row_id"]): item["output"] for item in observations}
    if outputs.keys() != {row["row_id"] for row in source["rows"]}:
        raise ArtifactError("bfcl_output_coverage_mismatch")
    plan = {
        "schema": PLAN_SCHEMA,
        "dataset": request["dataset"],
        "dataset_kind": "benchmark",
        "eval_set": request["eval_set"],
        "threshold": request["threshold"],
        "evaluators": [
            {"name": "bfcl-calls", "metric_id": "bfcl_python_calls", "threshold": 100}
        ],
        "rows": [
            {
                **row,
                "output": outputs[row["row_id"]],
                "metadata": {"bfcl_source_fingerprint": source["fingerprint"]},
            }
            for row in source["rows"]
        ],
    }
    return read_matrix_plan(plan)[0]
