"""Compile synthetic case requests and materialize their archived replies."""

from __future__ import annotations

import json
from hashlib import sha256
from typing import Any

from .artifacts import (
    PLAN_BYTES,
    RECORD_BYTES,
    ArtifactError,
    _fields,
    _fingerprint,
    _identifier,
    encode_artifact,
    parse_artifact,
    validate_json,
)
from .contracts import EvalCase
from .scenario_tables import read_scenario_source

REQUEST_SCHEMA = "open-evals-synthetic-input-request-v1"
PLAN_SCHEMA = "open-evals-synthetic-input-plan-v1"
RECORD_SCHEMA = "open-evals-synthetic-input-record-v1"
INSTRUCTIONS = "Return only valid JSON for synthetic evaluation inputs."
_MAX_REQUEST_BYTES = 64 * 1024
_OPTIONS = {
    "target_slug",
    "count",
    "scenarios",
    "persona",
    "red_team",
    "multi_turn",
    "seed",
}
_ROW_FIELDS = {
    "case_id",
    "scenario_id",
    "casuistica_id",
    "input",
    "query",
    "conversation",
    "turns",
    "history",
}


def synthetic_input_prompt(
    *,
    target_slug: str,
    count: int,
    scenarios: list[dict[str, Any]],
    persona: str | None,
    red_team: bool,
    multi_turn: bool,
    seed: str | int | None,
    target_label: str = "AI target",
    scenario_label: str = "Scenarios",
) -> str:
    return (
        f"Generate {count} realistic eval inputs for the {target_label} "
        f"`{target_slug}`. Return JSON as an array of objects with `case_id` "
        "and `input`. When multi-turn is enabled, return `conversation` as an array "
        "of user turns that can be sent sequentially to the target AI. Include "
        "ambiguity, multilingual cases, tool-use needs, and boundary cases "
        "when relevant.\n\n"
        f"Persona: {persona or 'mixed realistic users'}\n\n"
        f"Seed: {seed or 'unseeded'}\n"
        f"Multi-turn enabled: {multi_turn}\n"
        f"Red-team/adversarial mode: {red_team}\n\n"
        f"{scenario_label}:\n{json.dumps(scenarios, ensure_ascii=False)}"
    )


def _utf8(value: Any) -> bytes:
    if not isinstance(value, str):
        raise ArtifactError("invalid_synthetic_text")
    try:
        return value.encode("utf-8")
    except UnicodeError as exc:
        raise ArtifactError("invalid_synthetic_text") from exc


def _generated_rows(raw: str, *, legacy_response: bool) -> list[Any]:
    try:
        parsed = (
            json.loads(raw)
            if legacy_response
            else parse_artifact(_utf8(raw), PLAN_BYTES)
        )
    except (ValueError, RecursionError):
        if not legacy_response:
            raise
        return [{"case_id": "synthetic-1", "input": raw}]
    if not legacy_response:
        validate_json(parsed)
    if isinstance(parsed, dict):
        collection = parsed.get("items") or parsed.get("inputs") or parsed.get("cases")
        if isinstance(collection, list):
            parsed = collection
        else:
            parsed = [parsed]
    if isinstance(parsed, list):
        return parsed
    if legacy_response:
        return [{"case_id": "synthetic-1", "input": parsed}]
    raise ArtifactError("invalid_synthetic_response")


def _strict_row(row: Any, *, multi_turn: bool) -> None:
    if not isinstance(row, dict) or row.keys() - _ROW_FIELDS:
        raise ArtifactError("invalid_synthetic_response_row")
    for field in ("history", "conversation", "turns"):
        if field in row and (
            not isinstance(row[field], list)
            or any(not isinstance(turn, dict) for turn in row[field])
        ):
            raise ArtifactError("invalid_synthetic_response_turns")
    conversation = row.get("conversation") or row.get("turns")
    value = row.get("input", row.get("query"))
    if (conversation and not multi_turn) or (
        not conversation
        and (
            value is None
            or value in ("", [], {})
            or isinstance(value, str)
            and not value.strip()
        )
    ):
        raise ArtifactError("invalid_synthetic_response_input")
    for field in ("case_id", "scenario_id", "casuistica_id"):
        if field in row:
            _identifier(row[field])


def synthetic_input_cases(
    raw: str,
    *,
    target_slug: str,
    count: int,
    persona: str | None,
    red_team: bool,
    multi_turn: bool,
    seed: str | int | None,
    legacy_response: bool = False,
) -> list[EvalCase]:
    rows = _generated_rows(raw, legacy_response=legacy_response)
    if not legacy_response and len(rows) != count:
        raise ArtifactError("synthetic_response_count_mismatch")
    cases = []
    for item in rows[:count]:
        if not legacy_response:
            _strict_row(item, multi_turn=multi_turn)
        row = item if isinstance(item, dict) else {"input": item}
        conversation = row.get("conversation") or row.get("turns")
        history = row.get("history") or []
        input_value = (
            row.get("input") or row.get("query") or row
            if legacy_response
            else row.get("input", row.get("query"))
        )
        if isinstance(conversation, list) and conversation:
            input_value = {"conversation": conversation}
            history = [
                turn
                for turn in conversation
                if isinstance(turn, dict) and turn.get("response")
            ]
        cases.append(
            EvalCase(
                input=input_value,
                history=history if isinstance(history, list) else [],
                metadata={
                    "target_slug": target_slug,
                    "source": "eval_synthetic_generator",
                    "persona": persona,
                    "red_team": red_team,
                    "multi_turn": multi_turn,
                    "seed": seed,
                    "case_id": row.get("case_id"),
                    "casuistica_id": row.get("casuistica_id") or row.get("scenario_id"),
                },
            )
        )
    return cases


def plan_synthetic_inputs(value: Any) -> dict[str, Any]:
    fields = {"schema", *_OPTIONS}
    request = _fields(value, fields, fields | {"scenario_source"})
    if request["schema"] != REQUEST_SCHEMA:
        raise ArtifactError("unsupported_synthetic_request")
    _identifier(request["target_slug"])
    count, scenarios, seed, persona = (
        request[key] for key in ("count", "scenarios", "seed", "persona")
    )
    if (
        type(count) is not int
        or not 1 <= count <= 128
        or not isinstance(scenarios, list)
        or len(scenarios) > 128
        or any(not isinstance(case, dict) for case in scenarios)
        or (seed is not None and type(seed) not in (int, str))
        or (isinstance(seed, str) and len(seed) > 128)
        or (
            persona is not None
            and (not isinstance(persona, str) or len(persona) > 1024)
        )
        or any(type(request[key]) is not bool for key in ("red_team", "multi_turn"))
    ):
        raise ArtifactError("invalid_synthetic_request_options")
    try:
        validate_json(request)
        request = parse_artifact(encode_artifact(request), _MAX_REQUEST_BYTES)
        options = {key: request[key] for key in _OPTIONS}
        if "scenario_source" in request:
            rows = read_scenario_source(
                request["scenario_source"],
                max_rows=128 - len(scenarios),
                max_bytes=_MAX_REQUEST_BYTES,
            )
            options["scenarios"] = [*options["scenarios"], *rows]
            validate_json(options)
            if len(encode_artifact(options)) > _MAX_REQUEST_BYTES:
                raise ArtifactError("synthetic_scenarios_too_large")
    except UnicodeError as exc:
        raise ArtifactError("invalid_synthetic_text") from exc
    body = {
        "schema": PLAN_SCHEMA,
        "request": request,
        "instructions": INSTRUCTIONS,
        "prompt": synthetic_input_prompt(**options),
    }
    return {**body, "fingerprint": _fingerprint(body)}


def materialize_synthetic_inputs(value: Any) -> dict[str, Any]:
    fields = {"plan", "expected_plan_fingerprint", "response"}
    request = _fields(value, fields, fields)
    sealed = _fields(
        request["plan"],
        {"schema", "request", "instructions", "prompt", "fingerprint"},
        {"schema", "request", "instructions", "prompt", "fingerprint"},
    )
    plan = plan_synthetic_inputs(sealed["request"])
    if request["expected_plan_fingerprint"] != plan["fingerprint"] or sealed != plan:
        raise ArtifactError("synthetic_plan_pin_mismatch")
    response = _fields(request["response"], {"text", "sha256"}, {"text", "sha256"})
    raw = _utf8(response["text"])
    digest = sha256(raw).hexdigest()
    if digest != response["sha256"]:
        raise ArtifactError("synthetic_response_pin_mismatch")
    options = {key: plan["request"][key] for key in _OPTIONS - {"scenarios"}}
    try:
        cases = synthetic_input_cases(response["text"], **options)
        rows = [
            {
                "input": case.input,
                "history": case.history,
                "metadata": {
                    **case.metadata,
                    "source_kind": "red_team" if options["red_team"] else "synthetic",
                },
            }
            for case in cases
        ]
        validate_json(rows)
    except UnicodeError as exc:
        raise ArtifactError("invalid_synthetic_text") from exc
    source = encode_artifact(rows)
    if len(source) > PLAN_BYTES:
        raise ArtifactError("synthetic_dataset_too_large")
    body = {
        "schema": RECORD_SCHEMA,
        "plan_fingerprint": plan["fingerprint"],
        "response_sha256": digest,
        "dataset_kind": "synthetic_seed",
        "row_count": len(rows),
        "source": {
            "format": "json",
            "text": source.decode("utf-8"),
            "sha256": sha256(source).hexdigest(),
        },
    }
    if len(encode_artifact(body)) > RECORD_BYTES:
        raise ArtifactError("synthetic_dataset_too_large")
    return {**body, "fingerprint": _fingerprint(body)}
