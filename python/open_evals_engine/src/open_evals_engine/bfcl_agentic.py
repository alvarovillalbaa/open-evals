"""Pin BFCL agentic questions, memory preparation, and observed messages."""

from __future__ import annotations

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
from open_evals_engine.evaluators.bfcl_agentic import (
    AGENTIC_REFERENCE_SCHEMA,
    read_agentic_reference,
    read_agentic_trace,
)

BFCL_AGENTIC_PREPARE_BYTES = 4 * PLAN_BYTES
BFCL_AGENTIC_BIND_BYTES = 4 * PLAN_BYTES
BFCL_AGENTIC_INPUTS_SCHEMA = "open-evals-bfcl-agentic-inputs-v1"
_PREPARE_SCHEMA = "open-evals-bfcl-agentic-prepare-v1"
_SOURCE_SCHEMA = "open-evals-bfcl-agentic-cases-v1"
_CAPTURE_SCHEMA = "open-evals-bfcl-agentic-observations-v1"
_CLASS = {"web_search": "WebSearchAPI", "memory": "MemoryAPI"}
_SCENARIOS = {"customer", "finance", "healthcare", "notetaker", "student"}
_QUESTION_FIELDS = {"id", "question", "involved_classes"}
_WARMUP_FIELDS = _QUESTION_FIELDS | {"topic", "scenario"}
_SOURCE_FIELDS = {"source", "expected_fingerprint"}


def _category(value: Any) -> str:
    if not isinstance(value, str) or value not in _CLASS:
        raise ArtifactError("unsupported_bfcl_agentic_category")
    return value


def _scenario(value: Any) -> str:
    if not isinstance(value, str) or value not in _SCENARIOS:
        raise ArtifactError("invalid_bfcl_memory_scenario")
    return value


def _turns(value: Any) -> list:
    if not isinstance(value, list) or not 1 <= len(value) <= 64:
        raise ArtifactError("invalid_bfcl_agentic_question")
    for turn in value:
        if not isinstance(turn, list) or not 1 <= len(turn) <= 32:
            raise ArtifactError("invalid_bfcl_agentic_question")
        for message in turn:
            message = _fields(message, {"role", "content"}, {"role", "content"})
            if message["role"] != "user" or not isinstance(message["content"], str):
                raise ArtifactError("invalid_bfcl_agentic_question")
    return value


def _query(row: Any, category: str, row_id: str) -> dict:
    fields = _QUESTION_FIELDS | ({"scenario"} if category == "memory" else set())
    question = _fields(row, fields, fields)
    if (
        question["id"] != row_id
        or not row_id.startswith(category + "_")
        or question["involved_classes"] != [_CLASS[category]]
        or len(_turns(question["question"])) != 1
    ):
        raise ArtifactError("invalid_bfcl_agentic_question")
    if category == "memory":
        _scenario(question["scenario"])
    return question


def _warmup_session(row: Any, scenario: str) -> str:
    item = _fields(row, _WARMUP_FIELDS, _WARMUP_FIELDS)
    row_id = _identifier(item["id"])
    if (
        not row_id.startswith("memory_prereq_")
        or item["scenario"] != scenario
        or item["involved_classes"] != ["MemoryAPI"]
        or not isinstance(item["topic"], str)
    ):
        raise ArtifactError("invalid_bfcl_memory_preparation_session")
    _turns(item["question"])
    return row_id


def _check_reference(value: Any) -> None:
    try:
        read_agentic_reference(value)
    except ValueError as exc:
        raise ArtifactError(str(exc)) from exc


def _canonical_source(body: dict) -> bytes:
    try:
        validate_json(body)
        encoded = encode_artifact(body)
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc
    if len(encoded) + 128 > PLAN_BYTES:
        raise ArtifactError("bfcl_agentic_source_too_large")
    return encoded


def prepare_bfcl_agentic(value: Any) -> dict:
    fields = {
        "schema",
        "category",
        "case_ids",
        "questions",
        "answers",
        "memory_prerequisites",
    }
    request = _fields(value, fields, fields)
    if request["schema"] != _PREPARE_SCHEMA:
        raise ArtifactError("invalid_bfcl_agentic_prepare_schema")
    category = _category(request["category"])
    ids = _case_ids(request["case_ids"])
    questions_fields = _QUESTION_FIELDS | (
        {"scenario"} if category == "memory" else set()
    )
    answer_fields = {"id", "ground_truth", "source"} | (
        {"num_hops"} if category == "web_search" else set()
    )
    q_sha, questions = _read_file(request["questions"], category, questions_fields)
    a_sha, answers = _read_file(request["answers"], category, answer_fields)
    if questions.keys() != answers.keys() or not set(ids).issubset(questions):
        raise ArtifactError("bfcl_source_case_coverage_mismatch")

    rows = []
    for row_id in ids:
        query = _query(questions[row_id], category, row_id)
        target = {
            "schema": AGENTIC_REFERENCE_SCHEMA,
            "answers": answers[row_id]["ground_truth"],
        }
        _check_reference(target)
        rows.append({"row_id": row_id, "input": query, "expected": target})
    scenarios = (
        {row["input"]["scenario"] for row in rows} if category == "memory" else set()
    )
    prerequisite_files = _fields(request["memory_prerequisites"], scenarios, scenarios)
    prerequisites = {}
    for scenario in sorted(scenarios):
        digest, sessions = _read_file(
            prerequisite_files[scenario], "memory_prereq", _WARMUP_FIELDS
        )
        if not 1 <= len(sessions) <= 64:
            raise ArtifactError("invalid_bfcl_memory_preparation_sessions")
        for item in sessions.values():
            _warmup_session(item, scenario)
        prerequisites[scenario] = {
            "sha256": digest,
            "sessions": list(sessions.values()),
        }
    body = {
        "schema": _SOURCE_SCHEMA,
        "category": category,
        "questions_sha256": q_sha,
        "answers_sha256": a_sha,
        "rows": rows,
        "memory_prerequisites": prerequisites,
    }
    return {**body, "fingerprint": _digest(_canonical_source(body))}


def _prepared(value: Any, pin: Any) -> dict:
    fields = {
        "schema",
        "category",
        "questions_sha256",
        "answers_sha256",
        "rows",
        "memory_prerequisites",
        "fingerprint",
    }
    source = _fields(value, fields, fields)
    category = _category(source["category"])
    _pin(source["questions_sha256"])
    _pin(source["answers_sha256"])
    body = {key: source[key] for key in fields - {"fingerprint"}}
    if (
        source["schema"] != _SOURCE_SCHEMA
        or _digest(_canonical_source(body)) != _pin(pin)
        or source["fingerprint"] != pin
        or not isinstance(source["rows"], list)
    ):
        raise ArtifactError("bfcl_agentic_source_pin_mismatch")
    row_fields = {"row_id", "input", "expected"}
    rows = [_fields(row, row_fields, row_fields) for row in source["rows"]]
    _case_ids([row["row_id"] for row in rows])
    scenarios = set()
    for row in rows:
        query = _query(row["input"], category, row["row_id"])
        _check_reference(row["expected"])
        if category == "memory":
            scenarios.add(query["scenario"])
    bundles = _fields(source["memory_prerequisites"], scenarios, scenarios)
    for scenario, evidence in bundles.items():
        item = _fields(evidence, {"sha256", "sessions"}, {"sha256", "sessions"})
        _pin(item["sha256"])
        if (
            not isinstance(item["sessions"], list)
            or not 1 <= len(item["sessions"]) <= 64
        ):
            raise ArtifactError("invalid_bfcl_memory_preparation_sessions")
        ids = [_warmup_session(session, scenario) for session in item["sessions"]]
        if len(ids) != len(set(ids)):
            raise ArtifactError("invalid_bfcl_memory_preparation_sessions")
    return source


def bfcl_agentic_inputs(value: Any) -> dict:
    request = _fields(value, _SOURCE_FIELDS, _SOURCE_FIELDS)
    source = _prepared(request["source"], request["expected_fingerprint"])
    return {
        "schema": BFCL_AGENTIC_INPUTS_SCHEMA,
        "source_fingerprint": source["fingerprint"],
        "category": source["category"],
        "memory_prerequisites": source["memory_prerequisites"],
        "rows": [
            {"row_id": row["row_id"], "input": row["input"]} for row in source["rows"]
        ],
    }


def _observations(value: Any, source: dict, target: str) -> tuple[str, dict]:
    file = _fields(value, {"sha256", "text"}, {"sha256", "text"})
    if not isinstance(file["text"], str):
        raise ArtifactError("invalid_bfcl_agentic_observations")
    try:
        raw = file["text"].encode("utf-8")
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc
    pin = _pin(file["sha256"])
    if len(raw) > PLAN_BYTES or _digest(raw) != pin:
        raise ArtifactError("bfcl_agentic_observation_pin_mismatch")
    cols = {"schema", "source_fingerprint", "target_fingerprint", "rows"}
    observed = _fields(parse_artifact(raw, PLAN_BYTES), cols, cols)
    if (
        observed["schema"] != _CAPTURE_SCHEMA
        or observed["source_fingerprint"] != source["fingerprint"]
        or observed["target_fingerprint"] != target
    ):
        raise ArtifactError("bfcl_agentic_observation_contract_mismatch")
    rows = observed["rows"]
    expected = {row["row_id"] for row in source["rows"]}
    if not isinstance(rows, list) or len(rows) != len(expected):
        raise ArtifactError("bfcl_agentic_observation_coverage_mismatch")
    traces = {}
    for item in rows:
        row = _fields(item, {"row_id", "trace"}, {"row_id", "trace"})
        row_id = _identifier(row["row_id"])
        if row_id in traces or row_id not in expected:
            raise ArtifactError("bfcl_agentic_observation_coverage_mismatch")
        try:
            read_agentic_trace(row["trace"])
        except ValueError as exc:
            raise ArtifactError(str(exc)) from exc
        traces[row_id] = row["trace"]
    return pin, traces


def bfcl_agentic_matrix(value: Any) -> dict:
    fields = _SOURCE_FIELDS | {
        "expected_target_fingerprint",
        "observations",
        "dataset",
        "eval_set",
        "threshold",
    }
    request = _fields(value, fields, fields)
    source = _prepared(request["source"], request["expected_fingerprint"])
    target = _pin(request["expected_target_fingerprint"])
    observation_pin, traces = _observations(request["observations"], source, target)
    rows = []
    for row in source["rows"]:
        metadata = {"bfcl_source_fingerprint": source["fingerprint"]}
        if source["category"] == "memory":
            metadata["bfcl_memory_preparation_sha256"] = source["memory_prerequisites"][
                row["input"]["scenario"]
            ]["sha256"]
        rows.append(
            {
                **row,
                "output": traces[row["row_id"]],
                "metadata": metadata,
                "observation_provenance": {
                    "bfcl_agentic_target_fingerprint": target,
                    "bfcl_agentic_observations_sha256": observation_pin,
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
                    "name": "bfcl-last-answer",
                    "metric_id": "bfcl_agentic_last_answer",
                    "threshold": 100,
                },
            ],
            "rows": rows,
        }
    )[0]
