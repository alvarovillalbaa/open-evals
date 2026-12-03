"""Prepare immutable dataset revision bytes from reviewed cases or admitted snapshots."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

from open_evals_engine.contracts import CASE_VARIABLES, EvalCase, EvalDatasetContract
from open_evals_engine.dataset_preparation import read_fixture_rows
from open_evals_engine.datasets import (
    DatasetFormatError,
    _cases_from_rows,
    load_dataset_bytes,
)

DATASET_ROLES = frozenset(
    {
        "golden",
        "adversarial",
        "regression_bug",
        "calibration",
        "benchmark",
        "synthetic_seed",
        "real_world_snapshot",
        "fine_tuning_train",
        "fine_tuning_validation",
        "fine_tuning_holdout",
        "preference_train",
        "preference_validation",
        "preference_holdout",
    }
)
MATERIALIZATION_SOURCE_KINDS = frozenset({"git", "production_snapshot"})

_CANONICAL_COLUMNS = CASE_VARIABLES
# Version 2 is the case vocabulary (``expected``/``trace``). Version 1 revisions
# used ``expected_output``/``agent_chain_trace`` and must be re-materialized.
ROW_SCHEMA_VERSION = 2
_APPROVAL_KEYS = {
    "creator": ("creator", "created_by"),
    "reviewer": ("reviewer", "reviewed_by"),
    "approved_at": ("approved_at",),
    "source_reason": ("source_reason", "reason"),
}


class DatasetMaterializationError(ValueError):
    """A local dataset cannot become a governed immutable version."""


@dataclass(frozen=True)
class DatasetMaterializationRequest:
    source_path: Path | None
    dataset_key: str
    role: str
    source_ref: str
    source_version: str
    license: str
    source_kind: str = "git"
    prompt_package_checksum: str = ""
    sensitivity: str = "internal"


@dataclass(frozen=True)
class PreparedDataset:
    request: DatasetMaterializationRequest
    source_checksum: str
    rows_checksum: str
    manifest_checksum: str
    row_count: int
    row_ids: tuple[str, ...]
    row_schema: dict[str, Any]
    rows_bytes: bytes
    manifest_bytes: bytes

    def to_plan(self) -> dict[str, Any]:
        return {
            "schema": "dataset_materialization_plan",
            "schema_version": 1,
            "dataset_key": self.request.dataset_key,
            "role": self.request.role,
            "source_path": (
                str(self.request.source_path)
                if self.request.source_path is not None
                else None
            ),
            "source_kind": self.request.source_kind,
            "source_ref": self.request.source_ref,
            "source_version": self.request.source_version,
            "source_checksum": self.source_checksum,
            "rows_checksum": self.rows_checksum,
            "manifest_checksum": self.manifest_checksum,
            "row_count": self.row_count,
            "row_ids": list(self.row_ids),
            "row_schema": self.row_schema,
            "prompt_package_checksum": self.request.prompt_package_checksum,
        }


class DatasetMaterializer:
    """Prepare rows and a manifest before a caller persists or publishes them."""

    @classmethod
    def validate(cls, request: DatasetMaterializationRequest) -> PreparedDataset:
        cls._validate_request(request)
        if request.source_kind != "git" or request.source_path is None:
            raise DatasetMaterializationError(
                "File validation requires source_kind='git' and source_path"
            )
        try:
            source_bytes = request.source_path.read_bytes()
        except FileNotFoundError as exc:
            raise DatasetMaterializationError(
                f"Dataset file not found: {request.source_path}"
            ) from exc
        except OSError as exc:
            raise DatasetMaterializationError(
                f"Dataset file cannot be read: {request.source_path}: {exc}"
            ) from exc
        return cls.prepare_reviewed_bytes(request, source_bytes)

    @classmethod
    def prepare_reviewed_bytes(
        cls,
        request: DatasetMaterializationRequest,
        source_bytes: bytes,
        *,
        strict_json: bool = False,
        require_explicit_reference: bool = False,
    ) -> PreparedDataset:
        """Prepare a reviewed source already read by the caller."""
        cls._validate_request(request)
        if request.source_kind != "git" or request.source_path is None:
            raise DatasetMaterializationError(
                "File validation requires source_kind='git' and source_path"
            )
        if not source_bytes.strip():
            raise DatasetMaterializationError("Dataset file is empty")

        contract = EvalDatasetContract(
            name=request.dataset_key,
            source_path=str(request.source_path),
            dataset_kind="golden" if request.role == "golden" else "adversarial",
            source_kind="static",
        )
        try:
            if strict_json or require_explicit_reference:
                extension = request.source_path.suffix.lower()
                if extension not in (".json", ".jsonl"):
                    raise DatasetFormatError(
                        "A reviewed dataset requires .json or .jsonl"
                    )
                rows = read_fixture_rows(
                    source_bytes.decode("utf-8-sig"), extension[1:], request.role
                )
                for row in rows:
                    if require_explicit_reference and row.get("output") is not None:
                        raise DatasetMaterializationError(
                            "Reviewed reference rows must use expected, without captured output"
                        )
                    raw_id = row.get("id")
                    nested_id = (row.get("metadata") or {}).get("id")
                    if (
                        raw_id not in (None, "")
                        and nested_id not in (None, "")
                        and str(raw_id).strip() != str(nested_id).strip()
                    ):
                        raise DatasetMaterializationError(
                            "Dataset row has conflicting stable IDs"
                        )
                pairs = _cases_from_rows(contract, rows)
            else:
                pairs = load_dataset_bytes(
                    contract, data=source_bytes, filename=request.source_path.name
                )
        except (
            AttributeError,
            TypeError,
            UnicodeDecodeError,
            json.JSONDecodeError,
            DatasetFormatError,
        ) as exc:
            raise DatasetMaterializationError(
                f"Dataset cannot be parsed: {exc}"
            ) from exc
        if not pairs:
            raise DatasetMaterializationError("Dataset contains no rows")

        return cls._prepare_pairs(
            request=request,
            pairs=pairs,
            source_checksum=_sha256(source_bytes),
            require_approved=True,
        )

    @classmethod
    def prepare_rows(
        cls,
        pairs: Iterable[EvalCase],
        *,
        dataset_key: str,
        role: str,
        source_ref: str,
        source_version: str,
        license: str,
        source_kind: str = "production_snapshot",
        prompt_package_checksum: str = "",
        sensitivity: str = "restricted",
    ) -> PreparedDataset:
        """Prepare DB-native rows without reading or writing a repository file.

        Production sampling supplies stable call IDs in row metadata and a
        claimed-window identity in ``source_ref``. Approval metadata is not a
        row-level requirement for this evidence role; consent and claim policy
        remain the responsibility of the production trigger owner.
        """

        request = DatasetMaterializationRequest(
            source_path=None,
            dataset_key=dataset_key,
            role=role,
            source_ref=source_ref,
            source_version=source_version,
            license=license,
            source_kind=source_kind,
            prompt_package_checksum=prompt_package_checksum,
            sensitivity=sensitivity,
        )
        cls._validate_request(request)
        if source_kind != "production_snapshot" or role != "real_world_snapshot":
            raise DatasetMaterializationError(
                "DB-native production rows require source_kind='production_snapshot' "
                "and role='real_world_snapshot'"
            )
        prepared_pairs = list(pairs)
        if not prepared_pairs:
            raise DatasetMaterializationError("Dataset contains no rows")
        return cls._prepare_pairs(
            request=request,
            pairs=prepared_pairs,
            source_checksum=None,
            require_approved=False,
        )

    @classmethod
    def _prepare_pairs(
        cls,
        *,
        request: DatasetMaterializationRequest,
        pairs: Iterable[EvalCase],
        source_checksum: str | None,
        require_approved: bool,
    ) -> PreparedDataset:
        normalized_rows = [
            cls._normalize_pair(
                pair,
                request.role,
                require_approved=require_approved,
            )
            for pair in pairs
        ]

        row_ids = [str(row["metadata"]["row_id"]) for row in normalized_rows]
        seen: set[str] = set()
        duplicates: set[str] = set()
        for row_id in row_ids:
            if row_id in seen:
                duplicates.add(row_id)
            seen.add(row_id)
        if duplicates:
            raise DatasetMaterializationError(
                f"Dataset row IDs must be unique: {sorted(duplicates)}"
            )
        normalized_rows.sort(key=lambda row: str(row["metadata"]["row_id"]))
        rows_bytes = b"".join(
            _canonical_json_bytes(row) + b"\n" for row in normalized_rows
        )
        rows_checksum = _sha256(rows_bytes)
        resolved_source_checksum = source_checksum or rows_checksum
        row_schema = {
            "schema_key": "eval_dataset_row",
            "schema_version": ROW_SCHEMA_VERSION,
            "columns": list(_CANONICAL_COLUMNS),
            "required_columns": ["input", "metadata"],
            "sensitivity": request.sensitivity,
        }
        manifest = {
            "schema": "eval_dataset_manifest",
            "schema_version": 1,
            "dataset_key": request.dataset_key,
            "role": request.role,
            "source": {
                "kind": request.source_kind,
                "ref": request.source_ref,
                "version": request.source_version,
                "license": request.license,
                "checksum": resolved_source_checksum,
            },
            "normalized_rows_checksum": rows_checksum,
            "row_count": len(normalized_rows),
            "row_ids": [str(row["metadata"]["row_id"]) for row in normalized_rows],
            "row_checksums": [
                str(row["metadata"]["row_checksum"]) for row in normalized_rows
            ],
            "row_schema": row_schema,
            "prompt_package_checksum": request.prompt_package_checksum,
        }
        manifest_bytes = _canonical_json_bytes(manifest) + b"\n"
        return PreparedDataset(
            request=request,
            source_checksum=resolved_source_checksum,
            rows_checksum=rows_checksum,
            manifest_checksum=_sha256(manifest_bytes),
            row_count=len(normalized_rows),
            row_ids=tuple(manifest["row_ids"]),
            row_schema=row_schema,
            rows_bytes=rows_bytes,
            manifest_bytes=manifest_bytes,
        )

    @staticmethod
    def _validate_request(request: DatasetMaterializationRequest) -> None:
        if request.role not in DATASET_ROLES:
            raise DatasetMaterializationError(
                f"Unsupported dataset role: {request.role!r}"
            )
        if request.source_kind not in MATERIALIZATION_SOURCE_KINDS:
            raise DatasetMaterializationError(
                f"Unsupported dataset source_kind: {request.source_kind!r}"
            )
        for name in ("dataset_key", "source_ref", "source_version", "license"):
            if not str(getattr(request, name) or "").strip():
                raise DatasetMaterializationError(f"{name} is required")

    @classmethod
    def _normalize_pair(
        cls,
        pair: EvalCase,
        role: str,
        *,
        require_approved: bool,
    ) -> dict[str, Any]:
        if not isinstance(pair, EvalCase):
            raise DatasetMaterializationError("Dataset rows must be EvalCase instances")
        if pair.input is None or (
            isinstance(pair.input, str) and not pair.input.strip()
        ):
            raise DatasetMaterializationError(
                "Every dataset row requires a non-empty input"
            )
        metadata = dict(pair.metadata or {})
        explicit_ids = {
            str(metadata[key]).strip()
            for key in ("row_id", "id", "case_id")
            if metadata.get(key) not in (None, "")
        }
        if len(explicit_ids) > 1:
            raise DatasetMaterializationError(
                f"Dataset row has conflicting stable IDs: {sorted(explicit_ids)}"
            )
        row_id = next(iter(explicit_ids), "")
        if not row_id:
            raise DatasetMaterializationError(
                "Every dataset row requires an explicit row_id, id, or case_id"
            )
        if require_approved:
            cls._validate_approval(metadata=metadata, row_id=row_id)
        expected = pair.expected
        if role == "golden" and expected in (None, "", [], {}):
            raise DatasetMaterializationError(
                f"Golden row {row_id!r} requires an expected output"
            )
        if role == "real_world_snapshot" and pair.output in (None, "", [], {}):
            raise DatasetMaterializationError(
                f"Production snapshot row {row_id!r} requires captured output"
            )
        metadata["row_id"] = row_id
        metadata["dataset_role"] = role
        row = {
            "input": pair.input,
            "output": pair.output,
            "expected": expected,
            "context": pair.context,
            "history": pair.history,
            "trace": pair.trace,
            "metadata": metadata,
        }
        try:
            row_checksum = _sha256(_canonical_json_bytes(row))
        except (TypeError, ValueError) as exc:
            raise DatasetMaterializationError(
                f"Dataset row {row_id!r} is not strict JSON: {exc}"
            ) from exc
        row["metadata"] = {**metadata, "row_checksum": row_checksum}
        return row

    @staticmethod
    def _validate_approval(*, metadata: dict[str, Any], row_id: str) -> None:
        provenance = (
            str(metadata.get("provenance") or metadata.get("golden_status") or "")
            .strip()
            .lower()
        )
        if provenance != "approved":
            raise DatasetMaterializationError(f"Dataset row {row_id!r} is not approved")
        for label, aliases in _APPROVAL_KEYS.items():
            value = next(
                (metadata.get(alias) for alias in aliases if metadata.get(alias)), None
            )
            if value in (None, ""):
                raise DatasetMaterializationError(
                    f"Dataset row {row_id!r} requires approval field {label!r}"
                )
            if label == "approved_at":
                try:
                    approved_at = datetime.fromisoformat(
                        str(value).replace("Z", "+00:00")
                    )
                except ValueError as exc:
                    raise DatasetMaterializationError(
                        f"Dataset row {row_id!r} has an invalid approved_at"
                    ) from exc
                if approved_at.tzinfo is None or approved_at.utcoffset() is None:
                    raise DatasetMaterializationError(
                        f"Dataset row {row_id!r} approved_at must include a timezone"
                    )


def _canonical_json_bytes(value: Any) -> bytes:
    return json.dumps(
        value,
        allow_nan=False,
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")


def _sha256(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()
