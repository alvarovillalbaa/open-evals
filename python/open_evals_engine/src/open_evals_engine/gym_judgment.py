"""Prepare selected public gym evidence and bind a replayed graph judgment."""

from __future__ import annotations

import math
import re
from hashlib import sha256
from pathlib import Path
from time import monotonic
from typing import Any

from .artifacts import ArtifactError, encode_artifact, parse_artifact
from .calibration.heldout import GYM_CASE_SCHEMA
from .gym_episode import (
    GYM_INSPECT_BYTES,
    _MAX_STEPS,
    encode_episode,
    inspect_gym_episode,
)
from .system_verifier import SYSTEM_REPLAY_TIMEOUT, verify_system_archive

GYM_JUDGE_CASE_BYTES = GYM_INSPECT_BYTES + 32 * 1024
_SYSTEM_ARTIFACT_BYTES = 12 * 1024 * 1024
GYM_JUDGMENT_VERIFY_BYTES = GYM_JUDGE_CASE_BYTES + _SYSTEM_ARTIFACT_BYTES + 2048
GYM_CALIBRATION_CASE_BYTES = GYM_JUDGMENT_VERIFY_BYTES + 512
_PIN = re.compile(r"[a-f0-9]{64}")
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}")
_SOURCES = ("before", "after", "action", "reward", "terminated", "truncated")
_MAX_SAFE_INTEGER = (1 << 53) - 1
_CALIBRATION_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}")
_JUDGMENT_FIELDS = {
    "projection",
    "expected_case_fingerprint",
    "artifact",
    "expected_artifact_fingerprint",
    "expected_binding_fingerprint",
}


def _fields(value: Any, keys: set[str], error: str) -> dict[str, Any]:
    if not isinstance(value, dict) or value.keys() != keys:
        raise ArtifactError(error)
    return value


def _fingerprint(value: Any) -> str:
    return sha256(encode_artifact(value)).hexdigest()


def gym_judge_case_id(episode_pin: str, view: dict) -> str:
    return "gym-" + _fingerprint({"episode_fingerprint": episode_pin, "view": view})


def _pin(value: Any) -> str:
    if not isinstance(value, str) or not _PIN.fullmatch(value):
        raise ArtifactError("invalid_gym_judgment_pin")
    return value


def _path_part(part: Any) -> bool:
    if type(part) is int:
        return 0 <= part <= 1023
    if not isinstance(part, str):
        return False
    try:
        return 1 <= len(part.encode("utf-8")) <= 128
    except UnicodeError:
        return False


def read_gym_evidence_view(value: Any, step_count: int = _MAX_STEPS) -> dict:
    error = "invalid_gym_evidence_view"
    view = _fields(value, {"schema", "start", "end", "selectors"}, error)
    start, end, selectors = view["start"], view["end"], view["selectors"]
    if (
        view["schema"] != "open-evals-gym-evidence-view-v1"
        or type(start) is not int
        or type(end) is not int
        or not 0 <= start < end <= step_count
        or end - start > 16
        or not isinstance(selectors, list)
        or not 1 <= len(selectors) <= 12
    ):
        raise ArtifactError(error)
    seen = set()
    for selector in selectors:
        selection = _fields(selector, {"id", "source", "path"}, error)
        identity, path = selection["id"], selection["path"]
        if (
            not isinstance(identity, str)
            or not _ID.fullmatch(identity)
            or identity in seen
            or selection["source"] not in _SOURCES
            or not isinstance(path, list)
            or len(path) > 8
            or not all(map(_path_part, path))
        ):
            raise ArtifactError(error)
        seen.add(identity)
    return view


def _scalar(source: Any, path: list) -> Any:
    for part in path:
        if isinstance(source, dict) and isinstance(part, str) and part in source:
            source = source[part]
        elif isinstance(source, list) and type(part) is int and part < len(source):
            source = source[part]
        else:
            raise ArtifactError("gym_evidence_path_unavailable")
    if source is None or type(source) is bool:
        return source
    if (
        type(source) in (int, float)
        and abs(source) <= _MAX_SAFE_INTEGER
        and math.isfinite(source)
    ):
        return source
    if isinstance(source, str) and len(encode_artifact(source)) <= 2048:
        return source
    raise ArtifactError("gym_evidence_requires_bounded_scalar")


def prepare_gym_judge_case(value: Any) -> dict:
    request = _fields(
        value, {"record", "expected_fingerprint", "view"}, "invalid_gym_judge_case"
    )
    record = request["record"]
    inspected = inspect_gym_episode(
        {
            "record": record,
            "expected_fingerprint": request["expected_fingerprint"],
        }
    )
    if inspected["decision"] == "infrastructure_error":
        raise ArtifactError("gym_episode_unavailable_for_judgment")
    view = read_gym_evidence_view(request["view"], inspected["steps"])
    steps = record["steps"]
    turns = []
    for index in range(view["start"], view["end"]):
        step = steps[index]
        public = {
            "before": steps[index - 1]["observation"] if index else record["opening"],
            "after": step["observation"],
            **{
                key: step[key]
                for key in ("action", "reward", "terminated", "truncated")
            },
        }
        turns.append(
            {
                "step": index,
                "evidence": {
                    selection["id"]: _scalar(
                        public[selection["source"]], selection["path"]
                    )
                    for selection in view["selectors"]
                },
            }
        )
    case_input = {"turns": turns}
    if len(encode_artifact(case_input)) > 32 * 1024:
        raise ArtifactError("gym_judge_case_too_large")
    source = inspected["fingerprint"]
    case_id = gym_judge_case_id(source, view)
    body = {
        "schema": "open-evals-gym-judge-case-v1",
        "scope": "archived_evidence",
        "episode_fingerprint": source,
        "view_fingerprint": _fingerprint(view),
        "case": {"caseId": case_id, "input": case_input},
    }
    return {**body, "fingerprint": _fingerprint(body)}


def verify_gym_judgment(value: Any, *, system_verifier: Path) -> dict:
    return _verify_gym_judgment(value, system_verifier, SYSTEM_REPLAY_TIMEOUT)


def _verify_gym_judgment(value: Any, system_verifier: Path, timeout: float) -> dict:
    request = _fields(
        value,
        _JUDGMENT_FIELDS,
        "invalid_gym_judgment_request",
    )
    projected = prepare_gym_judge_case(request["projection"])
    if _pin(request["expected_case_fingerprint"]) != projected["fingerprint"]:
        raise ArtifactError("gym_judge_case_pin_mismatch")
    return replay_gym_judge_case(
        projected,
        request["artifact"],
        artifact_pin=_pin(request["expected_artifact_fingerprint"]),
        binding_pin=_pin(request["expected_binding_fingerprint"]),
        system_verifier=system_verifier,
        timeout=timeout,
    )


def replay_gym_judge_case(
    projected: dict,
    artifact: Any,
    *,
    artifact_pin: str,
    binding_pin: str,
    system_verifier: Path,
    timeout: float,
) -> dict:
    verified = verify_gym_judge_artifact(
        artifact,
        artifact_pin=artifact_pin,
        binding_pin=binding_pin,
        system_verifier=system_verifier,
        timeout=timeout,
        expected_case=projected["case"],
    )
    evaluation = artifact["run"]["evaluation"]
    required = [
        check for check in evaluation["checks"] if check["severity"] == "required"
    ]
    decision = (
        "incomplete"
        if any(check["status"] == "unavailable" for check in required)
        else verified["decision"]
    )
    body = {
        "schema": "open-evals-gym-judgment-verification-v1",
        "verified": True,
        "scope": "archived_evidence",
        "episode_fingerprint": projected["episode_fingerprint"],
        "view_fingerprint": projected["view_fingerprint"],
        "case_fingerprint": projected["fingerprint"],
        "artifact_fingerprint": artifact_pin,
        "binding_fingerprint": binding_pin,
        "decision": decision,
        "checks": [
            {"id": check["id"], "status": check["status"]} for check in required
        ],
    }
    return {**body, "fingerprint": _fingerprint(body)}


def verify_gym_judge_artifact(
    artifact: Any,
    *,
    artifact_pin: str,
    binding_pin: str,
    system_verifier: Path,
    timeout: float,
    expected_case: dict | None = None,
) -> dict:
    if not isinstance(artifact, dict) or artifact.get("fingerprint") != artifact_pin:
        raise ArtifactError("gym_judgment_artifact_pin_mismatch")
    raw = encode_episode(artifact, max_depth=45, sort_keys=False)
    if len(raw) > _SYSTEM_ARTIFACT_BYTES:
        raise ArtifactError("artifact_too_large")
    plan, bound = artifact.get("plan"), artifact.get("request")
    if (
        not isinstance(plan, dict)
        or plan.get("schema")
        not in (
            "open-evals-system-plan-v9",
            "open-evals-system-plan-v10",
            "open-evals-system-plan-v11",
            "open-evals-system-plan-v12",
        )
        or plan.get("nodes") != []
        or not isinstance(bound, dict)
        or bound.get("bindingFingerprint") != binding_pin
        or (
            expected_case is not None
            and (
                bound.get("caseId") != expected_case["caseId"]
                or encode_artifact(bound.get("input"))
                != encode_artifact(expected_case["input"])
            )
        )
    ):
        raise ArtifactError("gym_judgment_input_or_binding_mismatch")
    checks = plan.get("checks")
    if not isinstance(checks, list) or not any(
        isinstance(check, dict)
        and check.get("kind") == "semantic"
        and check.get("severity") == "required"
        for check in checks
    ):
        raise ArtifactError("gym_judgment_requires_semantic_gate")
    try:
        verified = parse_artifact(
            verify_system_archive(system_verifier, timeout, "verify", raw), 8192
        )
    except ArtifactError as exc:
        raise ArtifactError("gym_judgment_replay_mismatch") from exc
    if (
        not isinstance(verified, dict)
        or verified.get("verified") is not True
        or verified
        != {
            "verified": True,
            "bindingFingerprint": binding_pin,
            "decision": artifact.get("decision"),
            "fingerprint": artifact_pin,
        }
    ):
        raise OSError("System verifier returned a mismatched gym judgment receipt")
    return verified


def required_gym_semantic_checks(verified_artifact: dict) -> dict[str, dict]:
    return {
        check["id"]: check
        for check in verified_artifact["plan"]["checks"]
        if check["kind"] == "semantic" and check["severity"] == "required"
    }


def read_gym_calibration_stage(value: Any) -> dict:
    error = "invalid_gym_calibration_stage"
    kind = value.get("kind") if isinstance(value, dict) else None
    if kind == "member":
        stage = _fields(value, {"kind", "memberId"}, error)
        if isinstance(stage["memberId"], str) and _CALIBRATION_ID.fullmatch(
            stage["memberId"]
        ):
            return stage
    if kind in ("primary", "adjudicator", "fallback"):
        return _fields(value, {"kind"}, error)
    raise ArtifactError(error)


def require_gym_calibration_stage(check: dict, stage: dict) -> None:
    kind = stage["kind"]
    if kind == "member":
        declared = any(
            member["id"] == stage["memberId"] for member in check.get("council", [])
        )
    elif kind == "fallback":
        declared = "fallbackJudge" in check
    else:
        declared = (kind == "adjudicator") == ("council" in check)
    if not declared:
        raise ArtifactError("gym_calibration_stage_not_declared")


def gym_calibration_instrument(
    binding_pin: str, view: dict, check_id: str, stage: dict | None = None
) -> dict:
    target = {
        "schema": "open-evals-gym-trajectory-instrument-v1",
        "binding_fingerprint": binding_pin,
        "view_fingerprint": _fingerprint(view),
        "check_id": check_id,
    }
    model = "gym-trajectory-policy"
    if stage is not None:
        target.update(schema="open-evals-gym-trajectory-instrument-v2", stage=stage)
        model = "gym-trajectory-judge-stage"
    return {
        "provider": "open-evals",
        "model": model,
        "prompt_sha256": _fingerprint(target),
    }


def project_gym_calibration_case(value: Any, *, system_verifier: Path) -> dict:
    """Prepare review evidence for a verified required gym verdict or judge stage."""
    deadline = monotonic() + SYSTEM_REPLAY_TIMEOUT
    fields = {"judgment", "check_id", "group"}
    if isinstance(value, dict) and "stage" in value:
        fields.add("stage")
    request = _fields(value, fields, "invalid_gym_calibration_request")
    check, group = request["check_id"], request["group"]
    if any(
        not isinstance(key, str) or not _CALIBRATION_ID.fullmatch(key)
        for key in (check, group)
    ):
        raise ArtifactError("invalid_gym_calibration_request")
    target = ("--policy",)
    stage = None
    if "stage" in request:
        stage = read_gym_calibration_stage(request["stage"])
        kind = stage["kind"]
        target = (
            "--stage",
            f"member:{stage['memberId']}" if kind == "member" else kind,
        )
    judgment = request["judgment"]
    receipt = _verify_gym_judgment(judgment, system_verifier, deadline - monotonic())
    artifact = judgment["artifact"]
    required = required_gym_semantic_checks(artifact).get(check)
    if required is None:
        raise ArtifactError("gym_calibration_requires_required_semantic_check")
    if stage is not None:
        require_gym_calibration_stage(required, stage)
    case = parse_artifact(
        verify_system_archive(
            system_verifier,
            deadline - monotonic(),
            "calibration-case",
            encode_episode(artifact, max_depth=45, sort_keys=False),
            options=(
                "--fingerprint",
                receipt["artifact_fingerprint"],
                "--check",
                check,
                "--group",
                group,
                *target,
            ),
        ),
        GYM_JUDGE_CASE_BYTES,
    )
    if (
        not isinstance(case, dict)
        or case.get("schema") != "open-evals-system-calibration-case-v1"
        or case.get("source_sha256") != receipt["artifact_fingerprint"]
        or case.get("id") != artifact["request"]["caseId"]
        or case.get("group") != group
    ):
        raise OSError("System verifier returned unrelated gym calibration evidence")
    return {
        **case,
        "schema": GYM_CASE_SCHEMA,
        "instrument": gym_calibration_instrument(
            receipt["binding_fingerprint"], judgment["projection"]["view"], check, stage
        ),
    }
