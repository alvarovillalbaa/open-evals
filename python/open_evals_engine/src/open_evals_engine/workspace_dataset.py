"""Shared workspace dataset destination and request size checks."""

from __future__ import annotations

import re
from typing import Any

from .artifacts import PLAN_BYTES, ArtifactError, encode_artifact

_UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
DESTINATION_FIELDS = {
    "workspaceId",
    "datasetId",
    "versionId",
    "version",
    "expectedVersionId",
    "name",
}


def workspace_destination(value: Any, error: str) -> tuple[str, dict[str, Any]]:
    if not isinstance(value, dict) or value.keys() != DESTINATION_FIELDS:
        raise ArtifactError(error)
    destination = dict(value)
    workspace_id = destination.pop("workspaceId")
    name = destination["name"]
    if (
        not isinstance(workspace_id, str)
        or not workspace_id.strip()
        or len(workspace_id.encode()) > 512
        or "\0" in workspace_id
        or not isinstance(name, str)
        or not name.strip()
        or len(name.encode()) > 4096
        or "\0" in name
    ):
        raise ArtifactError(error)
    previous = destination["expectedVersionId"]
    version = destination["version"]
    ids = [destination["datasetId"], destination["versionId"]]
    if previous is not None:
        ids.append(previous)
    if (
        any(not isinstance(value, str) or not _UUID.fullmatch(value) for value in ids)
        or type(version) is not int
        or not 1 <= version <= 2_147_483_647
        or (version == 1) != (previous is None)
        or destination["versionId"] == previous
    ):
        raise ArtifactError(error)
    return workspace_id, destination


def workspace_dataset_draft(
    destination: dict[str, Any], rows: list[dict[str, Any]], error: str
) -> dict[str, Any]:
    draft = {
        "schemaVersion": "custom-dataset-draft-v1",
        **destination,
        "defaultReviewStatus": None,
        "format": "jsonl",
        "sourceText": "".join(
            encode_artifact(row).decode("utf-8") + "\n" for row in rows
        ),
    }
    save_request = {
        "schemaVersion": "custom-dataset-save-v1",
        "draft": draft,
        "expectedPreviewFingerprint": "0" * 64,
    }
    if len(encode_artifact(save_request)) > 2 * PLAN_BYTES:
        raise ArtifactError(error)
    return draft
