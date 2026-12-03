"""Serialize a host's provisioned pairs and require complete release coverage."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

SUITE_MANIFEST_SCHEMA = "eval_suite_manifest"
SUITE_MANIFEST_VERSION = 1


class EvalProvisioningError(RuntimeError):
    """A host could not provision comparable candidate and baseline runs."""


@dataclass(frozen=True)
class ProvisionedPair:
    """One target's run identities or the reason the pair was skipped."""

    slug: str
    dataset_revision_id: str | None = None
    candidate_execution_id: str | None = None
    baseline_execution_id: str | None = None
    candidate_checksum: str | None = None
    baseline_checksum: str | None = None
    skipped: str | None = None
    detail: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            key: value
            for key, value in {
                "slug": self.slug,
                "dataset_version_id": self.dataset_revision_id,
                "candidate_run_id": self.candidate_execution_id,
                "baseline_run_id": self.baseline_execution_id,
                "candidate_checksum": self.candidate_checksum,
                "baseline_checksum": self.baseline_checksum,
                "skipped": self.skipped,
                "detail": self.detail or None,
            }.items()
            if value is not None
        }


@dataclass(frozen=True)
class SuiteManifest:
    mode: str
    candidate_commit: str
    baseline_commit: str
    pairs: tuple[ProvisionedPair, ...] = field(default_factory=tuple)

    @property
    def gateable(self) -> tuple[ProvisionedPair, ...]:
        return tuple(pair for pair in self.pairs if pair.skipped is None)

    def require_gateable(self, *, allow_unchanged: bool = False) -> None:
        failures = [
            pair
            for pair in self.pairs
            if pair.skipped not in (None, "behavior_unchanged")
        ]
        if failures:
            raise EvalProvisioningError(
                "; ".join(f"{pair.slug}: {pair.skipped}" for pair in failures)
            )
        if not self.pairs or (not self.gateable and not allow_unchanged):
            raise EvalProvisioningError(
                "No comparable evaluation pairs were provisioned"
            )

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema": SUITE_MANIFEST_SCHEMA,
            "schema_version": SUITE_MANIFEST_VERSION,
            "generated_at": datetime.now(UTC).isoformat(),
            "mode": self.mode,
            "candidate_commit": self.candidate_commit,
            "baseline_commit": self.baseline_commit,
            "runs": [pair.to_dict() for pair in self.pairs],
        }

    def write(self, path: str | Path) -> Path:
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(
            json.dumps(self.to_dict(), indent=2, sort_keys=False) + "\n",
            encoding="utf-8",
        )
        return target
