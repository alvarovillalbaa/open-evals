"""Bind BFCL matrices to replayed reference and observed gym episodes."""

from __future__ import annotations

import ast
from typing import Any

from open_evals_engine.artifacts import (
    ArtifactError,
    _fields,
    _identifier,
    encode_artifact,
    parse_artifact,
    read_matrix_plan,
)
from open_evals_engine.bfcl import _digest, _pin
from open_evals_engine.bfcl_gym import read_call
from open_evals_engine.bfcl_multiturn import (
    _CAPTURE_SCHEMA,
    _prepared,
    bfcl_multiturn_matrix,
)
from open_evals_engine.evaluators.bfcl_multiturn import read_multiturn_trace
from open_evals_engine.gym_episode import (
    GYM_RECORD_BYTES,
    PLAN_SCHEMA,
    GymEpisodeRunner,
    _read_plan,
    encode_episode,
    inspect_gym_episode,
)
from open_evals_engine.gym_release import GYM_RELEASE_BYTES

BFCL_GYM_MATRIX_BYTES = GYM_RELEASE_BYTES
_SOURCE_FIELDS = {"source", "expected_fingerprint"}
_FIXTURE_FIELDS = {"id", "fingerprint"}
_EPISODE_FIELDS = {"text", "expected_fingerprint"}
_EVIDENCE_LIMIT = "max_evidence_value_bytes"


def _literal_call(text: str) -> dict:
    if len(text) > 8192:
        raise ArtifactError("bfcl_gym_reference_call_too_large")
    try:
        call = ast.parse(text, mode="eval").body
        if (
            not isinstance(call, ast.Call)
            or not isinstance(call.func, ast.Name)
            or any(keyword.arg is None for keyword in call.keywords)
            or len({keyword.arg for keyword in call.keywords}) != len(call.keywords)
        ):
            raise ValueError
        action = {
            "name": call.func.id,
            "args": [ast.literal_eval(argument) for argument in call.args],
            "kwargs": {
                keyword.arg: ast.literal_eval(keyword.value)
                for keyword in call.keywords
            },
        }
        read_call(action)
        encode_episode(action)
    except (ValueError, TypeError, SyntaxError, RecursionError) as exc:
        raise ArtifactError("invalid_bfcl_gym_literal_reference_call") from exc
    return action


def _fixture(value: Any) -> dict:
    fixture = _fields(value, _FIXTURE_FIELDS, _FIXTURE_FIELDS)
    _identifier(fixture["id"])
    _pin(fixture["fingerprint"])
    return fixture


def _reference_episode(source: dict, row: dict, fixture: dict, options: dict) -> dict:
    seed = options["seed"]
    if type(seed) is not int or not 0 <= seed <= 2**53 - 1:
        raise ArtifactError("invalid_gym_plan")
    task = {
        "bfcl_source_fingerprint": source["fingerprint"],
        "bfcl_question_sha256": _digest(row["question_json"].encode("utf-8")),
        "row_id": row["row_id"],
    }
    plan = _read_plan(
        {
            "schema": PLAN_SCHEMA,
            "episode_id": "bfcl-reference-"
            + _digest(encode_artifact({**task, "seed": seed})),
            "row_id": row["row_id"],
            "fixture": fixture,
            "task": task,
            "seed": seed,
            "max_steps": options["max_steps"],
            **(
                {_EVIDENCE_LIMIT: options[_EVIDENCE_LIMIT]}
                if _EVIDENCE_LIMIT in options
                else {}
            ),
            "gate": {"expected_end": "terminated", "min_reward": 0, "state_equals": []},
        }
    )
    actions = []
    for calls in row["reference_calls"]:
        if calls:
            actions.append({"calls": [_literal_call(text) for text in calls]})
        actions.append({"end_turn": True})
    if len(actions) > plan["max_steps"]:
        raise ArtifactError("bfcl_gym_reference_exceeds_step_limit")
    return {"plan": plan, "actions": actions}


def prepare_bfcl_gym_reference(value: Any) -> dict:
    fields = _SOURCE_FIELDS | {"fixture", "row_id", "seed", "max_steps"}
    request = _fields(value, fields, fields | {_EVIDENCE_LIMIT})
    source, _ = _prepared(request["source"], request["expected_fingerprint"])
    row_id = _identifier(request["row_id"])
    row = next((item for item in source["rows"] if item["row_id"] == row_id), None)
    if row is None:
        raise ArtifactError("bfcl_gym_unknown_case")
    return _reference_episode(source, row, _fixture(request["fixture"]), request)


def _episode(value: Any, row_id: str) -> dict:
    item = _fields(value, _EPISODE_FIELDS, _EPISODE_FIELDS)
    if not isinstance(item["text"], str):
        raise ArtifactError("invalid_bfcl_gym_episode_text")
    try:
        record = parse_artifact(item["text"].encode("utf-8"), GYM_RECORD_BYTES)
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc
    inspect_gym_episode(
        {"record": record, "expected_fingerprint": item["expected_fingerprint"]}
    )
    if record["plan"]["row_id"] != row_id:
        raise ArtifactError("bfcl_gym_episode_row_mismatch")
    if record["decision"] == "infrastructure_error":
        raise ArtifactError("bfcl_gym_episode_infrastructure_error")
    return record


def _trace(record: dict) -> dict:
    trace = record["final_state"].get("bfcl_multi_turn")
    try:
        turns = read_multiturn_trace(trace, allow_empty=True)
    except ValueError as exc:
        raise ArtifactError(str(exc)) from exc
    steps = []
    index = 0
    for step in record["steps"]:
        action = step["action"]
        if action == {"end_turn": True} and action["end_turn"] is True:
            if index >= len(turns) or turns[index]["steps"] != steps:
                raise ArtifactError("bfcl_gym_turn_capture_mismatch")
            steps = []
            index += 1
            continue
        batch = _fields(action, {"calls"}, {"calls"})["calls"]
        response = _fields(
            step["observation"],
            {"kind", "turn", "responses"},
            {"kind", "turn", "responses"},
        )
        results = response["responses"]
        if (
            response["kind"] != "results"
            or type(response["turn"]) is not int
            or response["turn"] != index
            or not isinstance(batch, list)
            or not batch
            or not isinstance(results, list)
            or len(batch) != len(results)
            or any(not isinstance(item, str) for item in results)
        ):
            raise ArtifactError("bfcl_gym_turn_capture_mismatch")
        steps.append([_digest(item.encode("utf-8")) for item in results])
    if index != len(turns):
        raise ArtifactError("bfcl_gym_turn_capture_mismatch")
    return trace


def _captures(source: dict, fixture: dict, role: str, traces: list[dict]) -> dict:
    body = encode_artifact(
        {
            "schema": _CAPTURE_SCHEMA,
            "role": role,
            "source_fingerprint": source["fingerprint"],
            "environment_fingerprint": fixture["fingerprint"],
            "rows": traces,
        }
    )
    return {"text": body.decode("utf-8"), "sha256": _digest(body)}


def bfcl_gym_matrix(value: Any, runner: GymEpisodeRunner) -> dict:
    matrix_fields = _SOURCE_FIELDS | {"dataset", "eval_set", "threshold"}
    fields = matrix_fields | {"fixture", "cases"}
    request = _fields(value, fields, fields)
    source, _ = _prepared(request["source"], request["expected_fingerprint"])
    fixture = _fixture(request["fixture"])
    rows = {row["row_id"]: row for row in source["rows"]}
    cases = request["cases"]
    if not isinstance(cases, list) or len(cases) != len(rows):
        raise ArtifactError("bfcl_gym_episode_coverage_mismatch")
    episodes = {}
    references, observations = {}, {}
    case_fields = {"row_id", "reference", "observed"}
    for raw in cases:
        case = _fields(raw, case_fields, case_fields)
        row_id = _identifier(case["row_id"])
        if row_id in episodes or row_id not in rows:
            raise ArtifactError("bfcl_gym_episode_coverage_mismatch")
        reference = _episode(case["reference"], row_id)
        observed = _episode(case["observed"], row_id)
        plan = reference["plan"]
        expected = _reference_episode(source, rows[row_id], fixture, plan)
        if (
            encode_episode(plan) != encode_episode(expected["plan"])
            or encode_episode([step["action"] for step in reference["steps"]])
            != encode_episode(expected["actions"])
            or reference["end"] != "terminated"
        ):
            raise ArtifactError("bfcl_gym_reference_episode_mismatch")
        for key in (
            "row_id",
            "fixture",
            "task",
            "seed",
            "max_steps",
            _EVIDENCE_LIMIT,
        ):
            if encode_episode(observed["plan"].get(key)) != encode_episode(
                plan.get(key)
            ):
                raise ArtifactError("bfcl_gym_episode_instrument_mismatch")
        episodes[row_id] = (reference, observed)
        references[row_id] = {"row_id": row_id, "trace": _trace(reference)}
        observations[row_id] = {"row_id": row_id, "trace": _trace(observed)}

    matrix = bfcl_multiturn_matrix(
        {
            **{key: request[key] for key in matrix_fields},
            "expected_environment_fingerprint": fixture["fingerprint"],
            "reference_capture": _captures(
                source, fixture, "reference", [references[key] for key in rows]
            ),
            "observed_capture": _captures(
                source, fixture, "observed", [observations[key] for key in rows]
            ),
        }
    )
    for row in matrix["rows"]:
        reference, observed = episodes[row["row_id"]]
        runner.verify(reference)
        runner.verify(observed)
        row["metadata"].update(
            {
                "bfcl_gym_fixture_id": fixture["id"],
                "bfcl_gym_reference_episode_fingerprint": reference["fingerprint"],
                "bfcl_gym_observed_episode_fingerprint": observed["fingerprint"],
            }
        )
    return read_matrix_plan(matrix)[0]
