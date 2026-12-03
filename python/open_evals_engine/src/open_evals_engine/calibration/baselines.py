"""Read reviewed, file-backed judge calibration baselines."""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Iterable
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Any

from ..artifacts import RECORD_BYTES, ArtifactError, parse_artifact
from ..change_impact import normalize_path

SCHEMA_VERSION = "eval-judge-calibration-baseline-v1"
SAFE_SLUG_RE = re.compile(r"[a-z0-9][a-z0-9_-]*")


def validate_baseline_slug(slug: Any, *, path: Path | None = None) -> str:
    if not isinstance(slug, str) or not SAFE_SLUG_RE.fullmatch(slug):
        location = f": {path}" if path is not None else ""
        raise ArtifactError(f"Invalid judge calibration baseline slug{location}")
    return slug


def baseline_path(*, directory: str | Path, slug: str) -> Path:
    return Path(directory) / f"{validate_baseline_slug(slug)}.json"


def payload_fingerprint(payload: dict[str, Any]) -> str:
    # This legacy identifier uses Python JSON spacing and retains float spelling.
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()[:24]


def _validate_payload(payload: Any, path: Path) -> dict[str, Any]:
    if not isinstance(payload, dict) or payload.get("schema_version") != SCHEMA_VERSION:
        raise ArtifactError(f"Invalid judge calibration baseline: {path}")
    if validate_baseline_slug(payload.get("target_slug"), path=path) != path.stem:
        raise ArtifactError(f"Judge calibration baseline slug mismatch: {path}")
    return payload


def _read_baseline(path: Path) -> tuple[dict[str, Any], str]:
    with path.open("rb") as handle:
        raw = handle.read(RECORD_BYTES + 1)
    try:
        payload = parse_artifact(raw, RECORD_BYTES)
    except ArtifactError as exc:
        raise ArtifactError(f"Invalid judge calibration baseline: {path}") from exc
    return _validate_payload(payload, path), hashlib.sha256(raw).hexdigest()


def load_baseline(*, directory: str | Path, slug: str) -> dict[str, Any] | None:
    path = baseline_path(directory=directory, slug=slug)
    try:
        payload, _ = _read_baseline(path)
    except FileNotFoundError:
        return None
    return {**payload, "fingerprint": payload_fingerprint(payload)}


def write_baseline(
    *, directory: str | Path, slug: str, payload: dict[str, Any]
) -> Path:
    path = baseline_path(directory=directory, slug=slug)
    normalized = {"schema_version": SCHEMA_VERSION, "target_slug": slug, **payload}
    encoded = (
        json.dumps(
            _validate_payload(normalized, path),
            ensure_ascii=False,
            indent=2,
            sort_keys=True,
        )
        + "\n"
    ).encode("utf-8")
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=path.parent, delete=False) as output:
        temporary = Path(output.name)
        try:
            output.write(encoded)
            output.close()
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)
    return path


def baseline_targets_for_paths(
    *, directory: str | Path, changed_paths: Iterable[str | Path]
) -> dict[str, list[str]]:
    """Index reviewed baseline slugs by changed instrument path."""
    targets, _ = baseline_routes_for_paths(
        directory=directory, changed_paths=changed_paths
    )
    return targets


def baseline_routes_for_paths(
    *, directory: str | Path, changed_paths: Iterable[str | Path]
) -> tuple[dict[str, list[str]], dict[str, str]]:
    """Resolve routes and hash the same file bytes used for each selected baseline."""
    changed = set(map(normalize_path, changed_paths))
    affected: dict[str, list[str]] = {}
    pins: dict[str, str] = {}
    if not changed:
        return affected, pins
    for path in sorted(Path(directory).glob("*.json")):
        payload, fingerprint = _read_baseline(path)
        instruments = payload.get("instrument_paths", [])
        if not isinstance(instruments, list) or any(
            not isinstance(value, str) for value in instruments
        ):
            raise ArtifactError(f"Invalid judge calibration instrument paths: {path}")
        matches = changed.intersection(map(normalize_path, instruments))
        if matches:
            slug = payload["target_slug"]
            pins[slug] = fingerprint
            for instrument in matches:
                affected.setdefault(instrument, []).append(slug)
    return affected, pins
