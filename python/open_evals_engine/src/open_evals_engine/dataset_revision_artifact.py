"""Prepare or reproduce a reviewed dataset revision from pinned UTF-8 source."""

from __future__ import annotations

import json
from hashlib import sha256
from pathlib import Path
from typing import Any

from open_evals_engine.artifacts import (
    PLAN_BYTES,
    RECORD_BYTES,
    ArtifactError,
    _fields,
    _fingerprint,
    _identifier,
    encode_artifact,
    validate_json,
)
from open_evals_engine.dataset_candidates import (
    REQUEST_BYTES as CANDIDATE_REQUEST_BYTES,
    build_dataset_candidate_artifact,
)
from open_evals_engine.dataset_materializer import (
    DATASET_ROLES,
    DatasetMaterializationError,
    DatasetMaterializationRequest,
    DatasetMaterializer,
    _canonical_json_bytes,
)
from open_evals_engine.workspace_dataset import (
    workspace_dataset_draft,
    workspace_destination,
)

REQUEST_SCHEMA = "open-evals-reviewed-dataset-revision-request-v1"
CANDIDATE_REVIEW_SCHEMA = "open-evals-candidate-dataset-revision-request-v1"
RECORD_SCHEMA = "open-evals-reviewed-dataset-revision-v1"
PREPARE_BYTES = CANDIDATE_REQUEST_BYTES + PLAN_BYTES
VERIFY_BYTES = PREPARE_BYTES + RECORD_BYTES + 1024
WORKSPACE_BYTES = VERIFY_BYTES + 8192
_REVIEWED_ROLES = DATASET_ROLES - {"real_world_snapshot"}


def _candidate_revision_request(
    value: dict[str, Any], *, system_verifier: Path | None
) -> dict[str, Any]:
    fields = {
        "schema",
        "candidate_request",
        "expected_candidate_fingerprint",
        "dataset_name",
        "dataset_key",
        "source",
        "prompt_package_checksum",
        "sensitivity",
        "approval",
        "rows",
    }
    request = _fields(value, fields, fields)
    dataset_name = _identifier(request["dataset_name"])
    source_fields = {"ref", "version", "license"}
    source = _fields(request["source"], source_fields, source_fields)
    approval_fields = {"creator", "reviewer", "approved_at"}
    approval = _fields(request["approval"], approval_fields, approval_fields)
    if any(
        not isinstance(item, str) or not item.strip() or len(item) > 1024
        for item in approval.values()
    ):
        raise ArtifactError("invalid_candidate_review_approval")
    selections = request["rows"]
    if not isinstance(selections, list) or not selections:
        raise ArtifactError("candidate_review_rows_required")

    draft = build_dataset_candidate_artifact(
        request["candidate_request"], system_verifier=system_verifier
    )
    if draft["fingerprint"] != request["expected_candidate_fingerprint"]:
        raise ArtifactError("candidate_review_draft_pin_mismatch")
    group = next(
        (item for item in draft["results"] if item["dataset_name"] == dataset_name),
        None,
    )
    if group is None:
        raise ArtifactError("candidate_review_unknown_dataset")
    candidates = {}
    for row in group["rows"]:
        metadata = row["metadata"]
        row_id = _identifier(
            metadata["id"]
            if draft["source"]["kind"] == "bugs"
            else metadata.get("row_id") or metadata["id"]
        )
        if row_id in candidates:
            raise ArtifactError("candidate_review_ambiguous_row")
        candidates[row_id] = row

    reviewed = {}
    for selection in selections:
        selection = _fields(selection, {"row_id"}, {"row_id", "expected"})
        row_id = _identifier(selection["row_id"])
        if row_id in reviewed:
            raise ArtifactError("candidate_review_duplicate_row")
        if row_id not in candidates:
            raise ArtifactError("candidate_review_unknown_row")
        row = dict(candidates[row_id])
        metadata = row["metadata"].copy()
        aliases = {
            key: metadata.pop(key) for key in ("id", "case_id") if key in metadata
        }
        for key in (
            "created_by",
            "reviewed_by",
            "golden_status",
            "row_checksum",
            "requires_expected",
        ):
            metadata.pop(key, None)
        row["metadata"] = {
            **metadata,
            **approval,
            "row_id": row_id,
            "provenance": "approved",
            "source_kind": "static",
            "candidate_source": {
                **draft["source"],
                "draft_fingerprint": draft["fingerprint"],
                "dataset_name": dataset_name,
                "row_id": row_id,
                "aliases": aliases,
            },
        }
        if "expected" in selection:
            row["expected"] = selection["expected"]
        if draft["dataset_kind"] == "golden" and row.get("expected") in (
            None,
            "",
            [],
            {},
        ):
            raise ArtifactError("candidate_review_expected_required")
        reviewed[row_id] = row

    try:
        for row in reviewed.values():
            validate_json(row)
        raw = b"".join(
            _canonical_json_bytes(reviewed[key]) + b"\n" for key in sorted(reviewed)
        )
    except UnicodeError as exc:
        raise ArtifactError("invalid_dataset_revision_text") from exc
    return {
        "schema": REQUEST_SCHEMA,
        "dataset_key": request["dataset_key"],
        "role": draft["dataset_kind"],
        "source": {
            **source,
            "filename": "reviewed.jsonl",
            "text": raw.decode("utf-8"),
            "sha256": sha256(raw).hexdigest(),
        },
        "prompt_package_checksum": request["prompt_package_checksum"],
        "sensitivity": request["sensitivity"],
    }


def prepare_dataset_revision(
    value: Any,
    *,
    require_explicit_reference: bool = False,
    system_verifier: Path | None = None,
) -> dict[str, Any]:
    if isinstance(value, dict) and value.get("schema") == CANDIDATE_REVIEW_SCHEMA:
        value = _candidate_revision_request(value, system_verifier=system_verifier)
    required = {
        "schema",
        "dataset_key",
        "role",
        "source",
        "prompt_package_checksum",
        "sensitivity",
    }
    request = _fields(value, required, required)
    if request["schema"] != REQUEST_SCHEMA:
        raise ArtifactError("unsupported_dataset_revision_request")
    dataset_key = _identifier(request["dataset_key"])
    role, prompt_checksum = request["role"], request["prompt_package_checksum"]
    if (
        not isinstance(role, str)
        or role not in _REVIEWED_ROLES
        or not isinstance(prompt_checksum, str)
        or prompt_checksum
        and (
            len(prompt_checksum) != 64
            or any(char not in "0123456789abcdef" for char in prompt_checksum)
        )
    ):
        raise ArtifactError("invalid_dataset_revision_options")
    source_fields = {"filename", "text", "sha256", "ref", "version", "license"}
    source = _fields(request["source"], source_fields, source_fields)
    filename = _identifier(source["filename"])
    if "/" in filename or Path(filename).suffix.lower() not in (".json", ".jsonl"):
        raise ArtifactError("invalid_dataset_revision_filename")
    for token in (
        source["ref"],
        source["version"],
        source["license"],
        request["sensitivity"],
    ):
        if not isinstance(token, str) or not token.strip() or len(token) > 1024:
            raise ArtifactError("invalid_dataset_revision_metadata")
    if not isinstance(source["text"], str):
        raise ArtifactError("invalid_dataset_revision_text")
    try:
        validate_json(request)
        raw = source["text"].encode("utf-8")
    except UnicodeError as exc:
        raise ArtifactError("invalid_dataset_revision_text") from exc
    if len(raw) > PLAN_BYTES:
        raise ArtifactError("artifact_too_large")
    if sha256(raw).hexdigest() != source["sha256"]:
        raise ArtifactError("dataset_revision_source_pin_mismatch")
    options = DatasetMaterializationRequest(
        source_path=Path(filename),
        dataset_key=dataset_key,
        role=role,
        source_ref=source["ref"],
        source_version=source["version"],
        license=source["license"],
        prompt_package_checksum=prompt_checksum,
        sensitivity=request["sensitivity"],
    )
    try:
        result = DatasetMaterializer.prepare_reviewed_bytes(
            options,
            raw,
            strict_json=True,
            require_explicit_reference=require_explicit_reference,
        )
    except DatasetMaterializationError as exc:
        raise ArtifactError("dataset_revision_review_or_row_validation_failed") from exc
    body = {
        "schema": RECORD_SCHEMA,
        "plan": result.to_plan(),
        "rows_jsonl": result.rows_bytes.decode("utf-8"),
        "manifest_json": result.manifest_bytes.decode("utf-8"),
    }
    if len(encode_artifact(body)) > RECORD_BYTES - 1024:
        raise ArtifactError("dataset_revision_too_large")
    return {**body, "fingerprint": _fingerprint(body)}


def _replay_dataset_revision(
    value: Any, *, system_verifier: Path | None
) -> dict[str, Any]:
    fields = {"request", "record", "expected_fingerprint"}
    verify = _fields(value, fields, fields)
    result = prepare_dataset_revision(
        verify["request"], system_verifier=system_verifier
    )
    if verify["expected_fingerprint"] != result["fingerprint"]:
        raise ArtifactError("dataset_revision_fingerprint_mismatch")
    try:
        validate_json(verify["record"])
    except UnicodeError as exc:
        raise ArtifactError("invalid_dataset_revision_record") from exc
    if encode_artifact(verify["record"]) != encode_artifact(result):
        raise ArtifactError("dataset_revision_record_replay_mismatch")
    return result


def verify_dataset_revision(
    value: Any, *, system_verifier: Path | None = None
) -> dict[str, Any]:
    result = _replay_dataset_revision(value, system_verifier=system_verifier)
    return {
        "verified": True,
        "fingerprint": result["fingerprint"],
        "rows_checksum": result["plan"]["rows_checksum"],
        "manifest_checksum": result["plan"]["manifest_checksum"],
    }


def prepare_dataset_revision_workspace(
    value: Any, *, system_verifier: Path | None = None
) -> dict[str, Any]:
    """Project the exact verified revision into an unsaved workspace draft."""
    fields = {"verification", "destination"}
    request = _fields(value, fields, fields)
    workspace_id, destination = workspace_destination(
        request["destination"], "invalid_revision_workspace_destination"
    )
    revision = _replay_dataset_revision(
        request["verification"], system_verifier=system_verifier
    )
    plan = revision["plan"]
    if plan["row_count"] > 100:
        raise ArtifactError("revision_workspace_row_limit")
    is_golden = plan["role"] == "golden"
    source = json.loads(revision["manifest_json"])["source"]
    lineage = {
        "revision_fingerprint": revision["fingerprint"],
        "dataset_key": plan["dataset_key"],
        "role": plan["role"],
        "rows_checksum": plan["rows_checksum"],
        "manifest_checksum": plan["manifest_checksum"],
        "prompt_package_checksum": plan["prompt_package_checksum"],
        "sensitivity": plan["row_schema"]["sensitivity"],
        "source": source,
    }
    rows = []
    for line in revision["rows_jsonl"].rstrip("\n").split("\n"):
        case = json.loads(line)
        metadata = case["metadata"]
        if "reviewed_revision" in metadata:
            raise ArtifactError("revision_workspace_reserved_provenance")
        row = {
            "rowKey": metadata["row_id"],
            "input": case["input"],
            "context": case["context"],
            "history": case["history"],
            "metadata": {**metadata, "reviewed_revision": lineage},
            "reviewStatus": "golden" if is_golden else "synthetic",
        }
        if case["expected"] is not None:
            row["expectedOutput"] = case["expected"]
        if is_golden:
            row["traceFixture"] = case["trace"]
        rows.append(row)
    return {
        "schema": "open-evals-reviewed-revision-workspace-draft-v1",
        "workspaceId": workspace_id,
        "revisionFingerprint": revision["fingerprint"],
        "draft": workspace_dataset_draft(
            destination, rows, "revision_workspace_draft_too_large"
        ),
    }
