"""Compile and verify a judge template from supplied text and evidence grants."""

from __future__ import annotations

from typing import Any

from open_evals_engine.artifacts import (
    PLAN_BYTES,
    RECORD_BYTES,
    ArtifactError,
    _fields,
    _fingerprint,
    _identifier,
    encode_artifact,
    read_matrix_case,
    validate_json,
)
from open_evals_engine.contracts import EvalCase
from open_evals_engine.evidence import (
    CANONICAL_EVIDENCE_PATHS,
    EVIDENCE_RUNTIME_VARIABLES,
    JudgeViewError,
    resolve_judge_view,
)
from open_evals_engine.judge_capture import (
    JUDGE_EVIDENCE_HEADER,
    uses_only_judge_variables,
)
from open_evals_engine.prompt_compiler import (
    compile_eval_prompt,
    compile_judge_messages,
    validate_score_judge_prompt,
)

REQUEST_SCHEMA = "open-evals-judge-compile-request-v1"
RECORD_SCHEMA = "open-evals-judge-compiled-v1"
VERIFY_BYTES = PLAN_BYTES + 1024
CASE_REQUEST_SCHEMA = "open-evals-judge-case-request-v1"
CASE_BYTES = 2 * PLAN_BYTES + 4096


def compile_judge(value: Any) -> dict[str, Any]:
    required = {"schema", "judge_id", "template", "blocks", "judge_view", "score_mode"}
    request = _fields(value, required, required)
    if request["schema"] != REQUEST_SCHEMA:
        raise ArtifactError("unsupported_judge_compile_request")
    name = _identifier(request["judge_id"])
    template, blocks, score_mode = (
        request[key] for key in ("template", "blocks", "score_mode")
    )
    if (
        not isinstance(template, str)
        or not template.strip()
        or not isinstance(blocks, dict)
        or len(blocks) > 128
        or any(not isinstance(text, str) for text in blocks.values())
        or score_mode not in (None, "numeric", "structured")
    ):
        raise ArtifactError("invalid_judge_compile_options")
    for key in blocks:
        _identifier(key)
    view_input = _fields(
        request["judge_view"],
        {"profile"},
        {"profile", "allow", "deny", "revision", "rationale"},
    )
    revision = view_input.get("revision", 1)
    if (
        not isinstance(view_input["profile"], str)
        or type(revision) is not int
        or not 1 <= revision <= 2**31 - 1
    ):
        raise ArtifactError("invalid_judge_view")
    if "rationale" in view_input:
        rationale = view_input["rationale"]
        if (
            not isinstance(rationale, str)
            or not rationale.strip()
            or len(rationale) > 4096
        ):
            raise ArtifactError("invalid_judge_view_rationale")
    for key in ("allow", "deny"):
        paths = view_input.get(key, [])
        if (
            not isinstance(paths, list)
            or len(paths) > 64
            or any(not isinstance(path, str) for path in paths)
        ):
            raise ArtifactError("invalid_judge_view")
    try:
        validate_json(request)
        view = resolve_judge_view({"judge_view": view_input})
    except (JudgeViewError, UnicodeError) as exc:
        raise ArtifactError("invalid_judge_view_or_text") from exc
    try:
        prompt = compile_eval_prompt(
            name,
            template,
            blocks=blocks,
            score_blocks=blocks if score_mode else None,
            maximum_bytes=PLAN_BYTES,
        )
    except ValueError as exc:
        raise ArtifactError("invalid_judge_template") from exc

    grants = view.granted_paths()
    variables = {
        variable for path in grants for variable in EVIDENCE_RUNTIME_VARIABLES[path]
    }
    if not grants or not uses_only_judge_variables(prompt.content, variables):
        raise ArtifactError("judge_template_outside_evidence_scope")
    if score_mode and validate_score_judge_prompt(
        prompt.content, allow_structured_output=score_mode == "structured"
    ):
        raise ArtifactError("incomplete_judge_score_contract")
    instrument = {
        "messages": compile_judge_messages(prompt, view),
        "view_fingerprint": view.fingerprint(),
        "score_mode": score_mode,
    }
    body = {
        "schema": RECORD_SCHEMA,
        "judge_id": name,
        "source_fingerprint": _fingerprint(request),
        "granted_paths": list(grants),
        "instrument_fingerprint": _fingerprint(instrument),
        **instrument,
    }
    return {**body, "fingerprint": _fingerprint(body)}


def _replay_compiled_judge(value: Any) -> dict[str, Any]:
    fields = {"request", "expected_fingerprint"}
    verification = _fields(value, fields, fields)
    record = compile_judge(verification["request"])
    if verification["expected_fingerprint"] != record["fingerprint"]:
        raise ArtifactError("judge_compile_fingerprint_mismatch")
    return record


def verify_compiled_judge(value: Any) -> dict[str, Any]:
    record = _replay_compiled_judge(value)
    return {
        "verified": True,
        "fingerprint": record["fingerprint"],
        "instrument_fingerprint": record["instrument_fingerprint"],
    }


def prepare_judge_case(value: Any) -> dict[str, Any]:
    """Render a provider-neutral request with case data confined to the user role."""
    fields = {"schema", "judge", "case"}
    request = _fields(value, fields, fields)
    if request["schema"] != CASE_REQUEST_SCHEMA:
        raise ArtifactError("unsupported_judge_case_request")
    return _prepare_judge_case(
        _replay_compiled_judge(request["judge"]), request["case"]
    )


def _prepare_judge_case(compiled: dict[str, Any], value: Any) -> dict[str, Any]:
    system = compiled["messages"][0]
    if not uses_only_judge_variables(system["content"], set()):
        raise ArtifactError("judge_case_system_evidence_forbidden")
    try:
        validate_json(value)
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc
    pair = read_matrix_case(value)
    evidence = _scoped_case_evidence(compiled, pair)
    sections = [
        f"{CANONICAL_EVIDENCE_PATHS[path][0]}:\n{encode_artifact(data).decode('utf-8')}"
        for path, data in evidence.items()
    ]
    body = {
        "schema": "open-evals-judge-case-v1",
        "row_id": pair.row_id,
        "judge_fingerprint": compiled["fingerprint"],
        "instrument_fingerprint": compiled["instrument_fingerprint"],
        "view_fingerprint": compiled["view_fingerprint"],
        "granted_paths": compiled["granted_paths"],
        "evidence_fingerprint": _fingerprint(evidence),
        "messages": [
            system,
            {"role": "user", "content": JUDGE_EVIDENCE_HEADER + "\n\n".join(sections)},
        ],
    }
    if len(encode_artifact(body)) > RECORD_BYTES - 1024:
        raise ArtifactError("artifact_too_large")
    return {**body, "fingerprint": _fingerprint(body)}


def _scoped_case_evidence(compiled: dict[str, Any], case: EvalCase) -> dict[str, Any]:
    variables = case.to_vars()
    granted = set(compiled["granted_paths"])
    return {
        path: variables[EVIDENCE_RUNTIME_VARIABLES[path][0]]
        for path in CANONICAL_EVIDENCE_PATHS
        if path in granted
    }


def verify_judge_case(value: Any) -> dict[str, Any]:
    """Replay the original judge and case against a retained case fingerprint."""
    fields = {"request", "expected_fingerprint"}
    proof = _fields(value, fields, fields)
    record = prepare_judge_case(proof["request"])
    if proof["expected_fingerprint"] != record["fingerprint"]:
        raise ArtifactError("judge_case_fingerprint_mismatch")
    return {
        "verified": True,
        "fingerprint": record["fingerprint"],
        "instrument_fingerprint": record["instrument_fingerprint"],
        "evidence_fingerprint": record["evidence_fingerprint"],
    }
