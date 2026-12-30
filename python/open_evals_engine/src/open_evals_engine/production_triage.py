"""Prepare a scoped transcript cohort for a registered reference reviewer."""

from __future__ import annotations

from typing import Any

from open_evals_engine.artifacts import (
    PLAN_BYTES,
    ArtifactError,
    _fields,
    _fingerprint,
    _identifier,
)
from open_evals_engine.production_reference import production_candidate_index
from open_evals_engine.production_snapshot import (
    SNAPSHOT_CANDIDATES_BYTES,
    _bounded,
    _exact,
    _sha,
    verify_production_snapshot,
)

TRIAGE_REQUEST_BYTES = SNAPSHOT_CANDIDATES_BYTES
TRIAGE_PLAN_BYTES = PLAN_BYTES // 2
TRIAGE_PLAN_SCHEMA = "open-evals-snapshot-triage-plan-v1"
_WINDOWED_PLAN_SCHEMA = "open-evals-snapshot-triage-plan-v2"
_CASE_LIMIT = 16
_WITHHELD_ROLES = {"system", "developer", "tool", "function"}
_TEXT_BLOCK_TYPES = {
    "user": {"text", "input_text"},
    "assistant": {"text", "output_text"},
}


def _required_text(content: Any) -> str:
    if not isinstance(content, str) or not content.strip():
        raise ArtifactError("snapshot_triage_requires_reviewed_text")
    return content


def _reviewed_text(role: str, content: Any) -> str | None:
    if not isinstance(content, list):
        return _required_text(content)
    parts = []
    for block in content:
        if not isinstance(block, dict) or not isinstance(block.get("type"), str):
            raise ArtifactError("snapshot_triage_requires_reviewed_text")
        if block["type"] in _TEXT_BLOCK_TYPES[role]:
            parts.append(_required_text(block.get("text")))
    return "\n".join(parts) if parts else None


def _history(row: dict) -> list[dict[str, str]]:
    messages = []
    for item in row.get("history", []):
        if not isinstance(item, dict) or not isinstance(item.get("role"), str):
            raise ArtifactError("invalid_snapshot_triage_history")
        role = item["role"]
        if role in _WITHHELD_ROLES:
            continue
        if role not in _TEXT_BLOCK_TYPES:
            raise ArtifactError("invalid_snapshot_triage_history")
        content = _reviewed_text(role, item.get("content"))
        if content is not None:
            messages.append({"role": role, "content": content})
    return messages


def _message_window(
    window: Any, messages: list[dict[str, str]]
) -> tuple[dict[str, int], list[dict[str, str]]]:
    if not isinstance(window, dict) or window.keys() != {"start", "end"}:
        raise ArtifactError("snapshot_triage_window_invalid")
    start, end = window["start"], window["end"]
    if (
        type(start) is not int
        or type(end) is not int
        or not 0 <= start < end <= len(messages)
        or end - start < 2
        or messages[start]["role"] != "user"
        or messages[end - 1]["role"] != "assistant"
    ):
        raise ArtifactError("snapshot_triage_window_invalid")
    metadata = {"start": start, "end": end, "source_message_count": len(messages)}
    return metadata, messages[start:end]


def prepare_production_triage(value: Any) -> dict:
    """Seal a replayed candidate view containing only reviewed conversation text."""
    _bounded(value, TRIAGE_REQUEST_BYTES)
    fields = {
        "candidate_report",
        "expected_candidate_fingerprint",
        "snapshot",
        "binding",
        "scope",
    }
    request = _fields(value, fields, fields | {"case_ids", "message_windows"})
    scope = request["scope"]
    if scope not in ("any", "multi_turn"):
        raise ArtifactError("invalid_snapshot_triage_scope")
    binding = _exact(request["binding"], {"systemId", "bindingFingerprint"})
    binding = {
        "systemId": _identifier(binding["systemId"]),
        "bindingFingerprint": _sha(binding["bindingFingerprint"]),
    }
    report = request["candidate_report"]
    report_pin = _sha(request["expected_candidate_fingerprint"])
    index = production_candidate_index(report, report_pin)
    source = _exact(
        request["snapshot"],
        {"record", "expected_manifest_fingerprint", "expected_snapshot_fingerprint"},
    )
    snapshot_pin = _sha(source["expected_snapshot_fingerprint"])
    manifest_pin = _sha(source["expected_manifest_fingerprint"])
    snapshots = report.get("snapshots")
    if not isinstance(snapshots, dict) or snapshots.get(snapshot_pin) != manifest_pin:
        raise ArtifactError("snapshot_triage_source_mismatch")
    archive = source["record"]
    verified = verify_production_snapshot(
        {"record": archive, "expected_manifest_fingerprint": manifest_pin}
    )
    if verified["fingerprint"] != snapshot_pin:
        raise ArtifactError("snapshot_triage_source_mismatch")

    available = {
        row
        for (pin, row), (kind, _) in index.items()
        if pin == snapshot_pin and kind != "execution_failures"
    }
    by_id = {row["row_id"]: row for row in archive["run"]["plan"]["rows"]}
    if "case_ids" in request:
        selection = request["case_ids"]
        if not isinstance(selection, list) or not 1 <= len(selection) <= _CASE_LIMIT:
            raise ArtifactError("snapshot_triage_case_limit")
        selected = {_identifier(case_id) for case_id in selection}
        if not selected <= available or len(selected) != len(selection):
            raise ArtifactError("snapshot_triage_case_not_selected")
    else:
        selected = available
    if not selected <= by_id.keys():
        raise ArtifactError("snapshot_triage_case_not_selected")

    windows = None
    if "message_windows" in request:
        windows = request["message_windows"]
        if (
            "case_ids" not in request
            or not isinstance(windows, dict)
            or windows.keys() != selected
        ):
            raise ArtifactError("snapshot_triage_window_selection_mismatch")

    manifest = {
        row["row_id"]: row["content_sha256"] for row in archive["manifest"]["rows"]
    }
    cases = []
    for case_id in sorted(selected):
        _, content_sha = index[snapshot_pin, case_id]
        if manifest[case_id] != content_sha:
            raise ArtifactError("snapshot_triage_case_pin_mismatch")
        row = by_id[case_id]
        messages = _history(row)
        if windows is None and scope == "multi_turn" and not any(
            message["role"] == "user" for message in messages
        ):
            if "case_ids" in request:
                raise ArtifactError("snapshot_triage_case_outside_scope")
            continue
        for role, field in (("user", "input"), ("assistant", "output")):
            content = _required_text(_reviewed_text(role, row[field]))
            messages.append({"role": role, "content": content})
        case: dict[str, Any] = {"case_id": case_id, "content_sha256": content_sha}
        if windows is not None:
            metadata, messages = _message_window(windows[case_id], messages)
            case["message_window"] = metadata
        user_turns = sum(message["role"] == "user" for message in messages)
        if scope == "multi_turn" and user_turns < 2:
            raise ArtifactError("snapshot_triage_case_outside_scope")
        cases.append({**case, "user_turn_count": user_turns, "messages": messages})
    if not 1 <= len(cases) <= _CASE_LIMIT:
        raise ArtifactError("snapshot_triage_case_limit")
    body = {
        "schema": TRIAGE_PLAN_SCHEMA if windows is None else _WINDOWED_PLAN_SCHEMA,
        "candidate_report_fingerprint": report_pin,
        "snapshot_fingerprint": snapshot_pin,
        "binding": binding,
        "scope": scope,
        "cases": cases,
    }
    result = {**body, "fingerprint": _fingerprint(body)}
    _bounded(result, TRIAGE_PLAN_BYTES)
    return result
