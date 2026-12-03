"""Bind an approved golden dataset revision to a pinned production selection."""

from __future__ import annotations

import json
from typing import Any

from open_evals_engine.artifacts import (
    PLAN_BYTES,
    RECORD_BYTES,
    ArtifactError,
    _fingerprint,
    _identifier,
    encode_artifact,
)
from open_evals_engine.dataset_revision_artifact import prepare_dataset_revision
from open_evals_engine.production_snapshot import (
    CANDIDATES_SCHEMA,
    CANDIDATES_WITH_FAILURES_SCHEMA,
    _bounded,
    _exact,
    _sha,
)
from open_evals_engine.workspace_dataset import (
    DESTINATION_FIELDS,
    workspace_dataset_draft,
    workspace_destination,
)

REFERENCE_REQUEST_BYTES = 2 * PLAN_BYTES
REFERENCE_VERIFY_BYTES = REFERENCE_REQUEST_BYTES + RECORD_BYTES + 1024
REFERENCE_WORKSPACE_BYTES = REFERENCE_VERIFY_BYTES + 8192
REFERENCE_SCHEMA = "open-evals-production-reference-revision-v1"
WORKSPACE_DRAFT_SCHEMA = "open-evals-production-reference-workspace-draft-v1"
_LINK_FIELDS = {
    "report_fingerprint",
    "kind",
    "archive_fingerprint",
    "case_id",
    "case_sha256",
}
_SNAPSHOT_GROUPS = ("highest", "lowest", "unscored")
_REQUEST_FIELDS = {
    "candidate_report",
    "expected_candidate_fingerprint",
    "revision_request",
}


def production_candidate_index(
    report: Any, pin: str
) -> dict[tuple[str, str], tuple[str, str]]:
    if not isinstance(report, dict) or report.get("schema") not in (
        CANDIDATES_SCHEMA,
        CANDIDATES_WITH_FAILURES_SCHEMA,
    ):
        raise ArtifactError("invalid_snapshot_reference_report")
    payload = {key: value for key, value in report.items() if key != "fingerprint"}
    if report.get("fingerprint") != pin or _fingerprint(payload) != pin:
        raise ArtifactError("snapshot_reference_report_pin_mismatch")

    groups = _SNAPSHOT_GROUPS
    if report["schema"] == CANDIDATES_WITH_FAILURES_SCHEMA:
        groups += ("execution_failures",)
    index = {}
    for group in groups:
        candidates = report.get(group)
        if not isinstance(candidates, list):
            raise ArtifactError("invalid_snapshot_reference_report")
        if group == "execution_failures":
            archive, case_id, digest = (
                "failure_cohort_fingerprint",
                "source_id",
                "source_sha256",
            )
        else:
            archive, case_id, digest = (
                "snapshot_fingerprint",
                "row_id",
                "content_sha256",
            )
        for candidate in candidates:
            if not isinstance(candidate, dict):
                raise ArtifactError("invalid_snapshot_reference_report")
            key = (_sha(candidate.get(archive)), _identifier(candidate.get(case_id)))
            if key in index:
                raise ArtifactError("duplicate_snapshot_reference_candidate")
            index[key] = (group, _sha(candidate.get(digest)))
    return index


def _prepare(request: dict[str, Any]) -> dict[str, Any]:
    pin = _sha(request["expected_candidate_fingerprint"])
    candidates = production_candidate_index(request["candidate_report"], pin)
    source = request["revision_request"]
    if not isinstance(source, dict) or source.get("role") != "golden":
        raise ArtifactError("snapshot_reference_requires_golden_revision")
    revision = prepare_dataset_revision(source, require_explicit_reference=True)
    used = set()
    for line in revision["rows_jsonl"].rstrip("\n").split("\n"):
        row = json.loads(line)
        link = _exact(row["metadata"].get("production_candidate"), _LINK_FIELDS)
        key = (_sha(link["archive_fingerprint"]), _identifier(link["case_id"]))
        if link["report_fingerprint"] != pin or candidates.get(key) != (
            link["kind"],
            link["case_sha256"],
        ):
            raise ArtifactError("snapshot_reference_candidate_mismatch")
        if key in used:
            raise ArtifactError("duplicate_snapshot_reference_candidate")
        used.add(key)

    body = {
        "schema": REFERENCE_SCHEMA,
        "candidate_report_fingerprint": pin,
        "revision": revision,
    }
    return {**body, "fingerprint": _fingerprint(body)}


def prepare_production_reference(value: Any) -> dict[str, Any]:
    _bounded(value, REFERENCE_REQUEST_BYTES)
    return _prepare(_exact(value, _REQUEST_FIELDS))


def _verified_revision(value: Any) -> dict[str, Any]:
    verification = _exact(value, {"request", "record", "expected_fingerprint"})
    pin = _sha(verification["expected_fingerprint"])
    result = _prepare(_exact(verification["request"], _REQUEST_FIELDS))
    if result["fingerprint"] != pin:
        raise ArtifactError("snapshot_reference_revision_pin_mismatch")
    if encode_artifact(verification["record"]) != encode_artifact(result):
        raise ArtifactError("snapshot_reference_revision_replay_mismatch")
    return result


def verify_production_reference(value: Any) -> dict[str, Any]:
    _bounded(value, REFERENCE_VERIFY_BYTES)
    result = _verified_revision(value)
    return {
        "verified": True,
        "fingerprint": result["fingerprint"],
        "revision_fingerprint": result["revision"]["fingerprint"],
    }


def prepare_production_reference_workspace(value: Any) -> dict[str, Any]:
    """Replay the approved reference and project it into the workspace draft format."""
    _bounded(value, REFERENCE_WORKSPACE_BYTES)
    request = _exact(value, {"verification", "destination"})
    workspace_id, destination = workspace_destination(
        _exact(request["destination"], DESTINATION_FIELDS),
        "invalid_reference_workspace_destination",
    )
    result = _verified_revision(request["verification"])
    lines = result["revision"]["rows_jsonl"].rstrip("\n").split("\n")
    if len(lines) > 100:
        raise ArtifactError("reference_workspace_row_limit")
    rows = []
    for line in lines:
        row = json.loads(line)
        metadata = row["metadata"]
        # Keep the case link and the exact approved package pin in workspace storage.
        metadata["production_candidate"]["reference_fingerprint"] = result[
            "fingerprint"
        ]
        rows.append(
            {
                "rowKey": metadata["row_id"],
                "input": row["input"],
                "expectedOutput": row["expected"],
                "context": row["context"],
                "history": row["history"],
                "traceFixture": row["trace"],
                "metadata": metadata,
                "reviewStatus": "golden",
            }
        )
    return {
        "schema": WORKSPACE_DRAFT_SCHEMA,
        "workspaceId": workspace_id,
        "referenceFingerprint": result["fingerprint"],
        "draft": workspace_dataset_draft(
            destination, rows, "reference_workspace_draft_too_large"
        ),
    }
