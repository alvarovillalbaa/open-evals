"""Fingerprint approved repository sources without checking out a revision."""

from __future__ import annotations

import os
import re
import subprocess
from collections.abc import Iterable, Iterator
from hashlib import sha256
from pathlib import Path
from typing import Any, BinaryIO

from .artifacts import (
    ArtifactError,
    _fields,
    _fingerprint,
    _identifier,
    encode_artifact,
)

REQUEST_SCHEMA = "open-evals-repository-behavior-request-v1"
PIN_SCHEMA = "open-evals-repository-behavior-pin-v1"
PAIR_REQUEST_SCHEMA = "open-evals-repository-pair-request-v1"
PAIR_SCHEMA = "open-evals-repository-pair-v1"
_COMMIT = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})")
_DIGEST = re.compile(r"[0-9a-f]{64}")
_SOURCE_LIMIT = 256


class BehaviorFingerprintError(RuntimeError):
    """The declared source could not be fingerprinted."""


def _git(
    *args: str, repo_root: Path | None = None, output: BinaryIO | None = None
) -> bytes:
    try:
        result = subprocess.run(
            ["git", *args],
            cwd=repo_root,
            env={
                **os.environ,
                "GIT_NO_LAZY_FETCH": "1",
                "GIT_NO_REPLACE_OBJECTS": "1",
                "GIT_OPTIONAL_LOCKS": "0",
            },
            stdout=output if output is not None else subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=True,
        )
        return result.stdout if output is None else b""
    except FileNotFoundError as exc:
        raise BehaviorFingerprintError("git is not available") from exc
    except subprocess.CalledProcessError as exc:
        details = (exc.stderr or b"").decode("utf-8", errors="replace").strip()
        raise BehaviorFingerprintError(
            f"git {' '.join(args)} failed: {details}"
        ) from exc


def resolve_commit(ref: str, *, repo_root: Path | None = None) -> str:
    """Resolve a local revision to the exact commit object it names."""
    if not isinstance(ref, str) or not ref.strip() or "\0" in ref:
        raise BehaviorFingerprintError("Invalid evaluation revision")
    return (
        _git(
            "rev-parse",
            "--verify",
            "--end-of-options",
            f"{ref}^{{commit}}",
            repo_root=repo_root,
        )
        .decode()
        .strip()
    )


def merge_base(
    candidate: str, baseline_ref: str, *, repo_root: Path | None = None
) -> str:
    candidate_commit = resolve_commit(candidate, repo_root=repo_root)
    baseline = resolve_commit(baseline_ref, repo_root=repo_root)
    return (
        _git("merge-base", candidate_commit, baseline, repo_root=repo_root)
        .decode()
        .strip()
    )


def _source_path(value: str) -> str:
    if (
        not isinstance(value, str)
        or any(ch in value for ch in "\0\r\n\\")
        or any(part in {"", ".", ".."} for part in value.split("/"))
    ):
        raise BehaviorFingerprintError("Invalid repository source path")
    return value


def _source_selectors(value: Any) -> list[str]:
    if not isinstance(value, list) or not 1 <= len(value) <= _SOURCE_LIMIT:
        raise ArtifactError("invalid_repository_behavior_sources")
    return sorted({_source_path(source) for source in value})


def _exact_commit(value: str) -> str:
    if not isinstance(value, str) or not _COMMIT.fullmatch(value):
        raise BehaviorFingerprintError("Expected an exact repository commit")
    return value


def git_tracked_files(
    commit: str, source: str, *, repo_root: Path | None
) -> list[tuple[str, str]]:
    """Expand one literal selector to sorted tracked paths and their Git modes."""
    raw = _git(
        "--literal-pathspecs",
        "ls-tree",
        "--full-tree",
        "-r",
        "-z",
        _exact_commit(commit),
        "--",
        _source_path(source),
        repo_root=repo_root,
    )
    try:
        files = []
        for entry in raw.decode("utf-8").split("\0"):
            if entry:
                metadata, path = entry.split("\t", 1)
                mode, _, _ = metadata.split(" ")
                files.append((_source_path(path), mode))
        return sorted(files)
    except UnicodeError as exc:
        raise BehaviorFingerprintError(
            "Repository source paths must use UTF-8"
        ) from exc


def git_tracked_paths(commit: str, source: str, *, repo_root: Path | None) -> list[str]:
    return [path for path, _ in git_tracked_files(commit, source, repo_root=repo_root)]


def git_blob(commit: str, path: str, *, repo_root: Path | None) -> bytes:
    revision = f"{_exact_commit(commit)}:{_source_path(path)}"
    try:
        return _git("cat-file", "blob", revision, repo_root=repo_root)
    except BehaviorFingerprintError as exc:
        raise BehaviorFingerprintError(
            f"cannot read {path!r} at {commit!r}: {exc}"
        ) from exc


def _checksum(entries: Iterable[tuple[str, bytes]], *, slug: str) -> str:
    digest = sha256()
    if slug:
        digest.update(f"slug={slug}\n".encode())
    for path, data in entries:
        digest.update(f"path={path}\n".encode())
        digest.update(data)
        digest.update(b"\n")
    return digest.hexdigest()


def git_behavior_checksum(
    slug: str, commit: str, sources: Iterable[str], *, repo_root: Path | None = None
) -> str:
    """Hash literal selectors in Clous's retained behavior checksum format."""
    resolved = resolve_commit(commit, repo_root=repo_root)
    ordered = sorted({_source_path(source) for source in sources})
    return _checksum(
        _git_entries(resolved, ordered, repo_root=repo_root),
        slug=slug,
    )


def _git_entries(
    commit: str, sources: Iterable[str], *, repo_root: Path | None
) -> Iterator[tuple[str, bytes]]:
    for source in sources:
        for path in git_tracked_paths(commit, source, repo_root=repo_root):
            yield path, git_blob(commit, path, repo_root=repo_root)


def filesystem_tree_checksum(
    root: Path, sources: Iterable[str], *, slug: str = "", git_order: bool = False
) -> str:
    """Check staged bytes in Git path order for behavior or legacy order for instruments."""
    resolved_root = root.resolve()

    def entries() -> Iterator[tuple[str, bytes]]:
        for source in sources:
            target = root / _source_path(source)
            if target.is_symlink() or not target.resolve().is_relative_to(
                resolved_root
            ):
                raise BehaviorFingerprintError(
                    "Evaluation source must be regular repository files"
                )
            files = target.rglob("*") if target.is_dir() else [target]
            for file in sorted(files, key=Path.as_posix if slug or git_order else None):
                if "__pycache__" in file.parts:
                    continue
                if file.is_symlink() or not file.resolve().is_relative_to(
                    resolved_root
                ):
                    raise BehaviorFingerprintError(
                        "Evaluation source must be regular repository files"
                    )
                if file.is_file():
                    yield file.relative_to(root).as_posix(), file.read_bytes()

    return _checksum(entries(), slug=slug)


def pin_repository_behavior(value: Any, *, repo_root: Path) -> dict[str, Any]:
    keys = {"schema", "target", "ref", "sources"}
    request = _fields(value, keys, keys)
    if request["schema"] != REQUEST_SCHEMA:
        raise ArtifactError("unsupported_repository_behavior_request")
    target = _identifier(request["target"])
    ordered = _source_selectors(request["sources"])
    commit = resolve_commit(request["ref"], repo_root=repo_root)
    return {
        "schema": PIN_SCHEMA,
        "target": target,
        "commit": commit,
        "sources": ordered,
        "behavior_checksum": git_behavior_checksum(
            target, commit, ordered, repo_root=repo_root
        ),
    }


def verify_repository_behavior(value: Any, *, repo_root: Path) -> dict[str, Any]:
    keys = {"schema", "target", "commit", "sources", "behavior_checksum"}
    pin = _fields(value, keys, keys)
    if pin["schema"] != PIN_SCHEMA:
        raise ArtifactError("unsupported_repository_behavior_pin")
    expected = pin_repository_behavior(
        {
            "schema": REQUEST_SCHEMA,
            "target": pin["target"],
            "ref": _exact_commit(pin["commit"]),
            "sources": pin["sources"],
        },
        repo_root=repo_root,
    )
    if expected != pin:
        raise ArtifactError("repository_behavior_pin_mismatch")
    return {
        "verified": True,
        "commit": expected["commit"],
        "behavior_checksum": expected["behavior_checksum"],
    }


def repository_sources_overlap(
    sources: Iterable[str], protected: Iterable[str]
) -> bool:
    protected = tuple(protected)
    return any(
        a == b or a.startswith(b + "/") or b.startswith(a + "/")
        for a in sources
        for b in protected
    )


def prepare_repository_pair(value: Any, *, repo_root: Path) -> dict[str, Any]:
    """Bind both behavior arms and the candidate-side instrument to Git objects."""
    fields = {
        "schema",
        "target",
        "candidate_ref",
        "upstream_ref",
        "behavior_sources",
        "instrument_sources",
    }
    request = _fields(value, fields, fields)
    if request["schema"] != PAIR_REQUEST_SCHEMA:
        raise ArtifactError("unsupported_repository_pair_request")
    target = _identifier(request["target"])
    behavior = _source_selectors(request["behavior_sources"])
    instrument = _source_selectors(request["instrument_sources"])
    if repository_sources_overlap(behavior, instrument):
        raise ArtifactError("repository_pair_overlapping_sources")

    candidate = resolve_commit(request["candidate_ref"], repo_root=repo_root)
    upstream = resolve_commit(request["upstream_ref"], repo_root=repo_root)
    baseline = merge_base(candidate, upstream, repo_root=repo_root)
    arms = {
        side: {
            "commit": commit,
            "behavior_checksum": _checksum(
                _git_entries(commit, behavior, repo_root=repo_root), slug=target
            ),
        }
        for side, commit in (("baseline", baseline), ("candidate", candidate))
    }
    empty_behavior = _checksum((), slug=target)
    if all(arm["behavior_checksum"] == empty_behavior for arm in arms.values()):
        raise ArtifactError("repository_pair_behavior_sources_missing")
    instrument_hash = _checksum(
        _git_entries(candidate, instrument, repo_root=repo_root), slug=""
    )
    if instrument_hash == _checksum((), slug=""):
        raise ArtifactError("repository_pair_instrument_sources_missing")
    changed = (
        arms["baseline"]["behavior_checksum"] != arms["candidate"]["behavior_checksum"]
    )
    body = {
        "schema": PAIR_SCHEMA,
        "target": target,
        "upstream_commit": upstream,
        "behavior_sources": behavior,
        "instrument_sources": instrument,
        "instrument_checksum": instrument_hash,
        **arms,
        "status": "ready" if changed else "behavior_unchanged",
    }
    return {**body, "fingerprint": _fingerprint(body)}


def read_repository_pair(value: Any, expected_fingerprint: Any) -> dict[str, Any]:
    """Check a retained pair fingerprint without access to its Git repository."""
    fields = {
        "schema",
        "target",
        "upstream_commit",
        "behavior_sources",
        "instrument_sources",
        "instrument_checksum",
        "baseline",
        "candidate",
        "status",
        "fingerprint",
    }
    plan = _fields(value, fields, fields)
    if plan["schema"] != PAIR_SCHEMA:
        raise ArtifactError("unsupported_repository_pair")
    _identifier(plan["target"])
    _exact_commit(plan["upstream_commit"])
    hashes = [plan["instrument_checksum"]]
    for side in ("baseline", "candidate"):
        arm_fields = {"commit", "behavior_checksum"}
        arm = _fields(plan[side], arm_fields, arm_fields)
        _exact_commit(arm["commit"])
        hashes.append(arm["behavior_checksum"])
    for key in ("behavior_sources", "instrument_sources"):
        if plan[key] != _source_selectors(plan[key]):
            raise ArtifactError("invalid_repository_pair_sources")
    if not all(isinstance(pin, str) and _DIGEST.fullmatch(pin) for pin in hashes):
        raise ArtifactError("invalid_repository_pair_checksum")
    changed = hashes[1] != hashes[2]
    if plan["status"] != ("ready" if changed else "behavior_unchanged"):
        raise ArtifactError("invalid_repository_pair_status")
    body = {key: item for key, item in plan.items() if key != "fingerprint"}
    if expected_fingerprint != plan[
        "fingerprint"
    ] or expected_fingerprint != _fingerprint(body):
        raise ArtifactError("repository_pair_fingerprint_mismatch")
    return plan


def verify_repository_pair(value: Any, *, repo_root: Path) -> dict[str, Any]:
    fields = {"plan", "expected_fingerprint"}
    check = _fields(value, fields, fields)
    plan = read_repository_pair(check["plan"], check["expected_fingerprint"])
    replay = prepare_repository_pair(
        {
            "schema": PAIR_REQUEST_SCHEMA,
            "target": plan["target"],
            "candidate_ref": plan["candidate"]["commit"],
            "upstream_ref": plan["upstream_commit"],
            "behavior_sources": plan["behavior_sources"],
            "instrument_sources": plan["instrument_sources"],
        },
        repo_root=repo_root,
    )
    if encode_artifact(replay) != encode_artifact(plan):
        raise ArtifactError("repository_pair_replay_mismatch")
    return {
        "verified": True,
        "fingerprint": replay["fingerprint"],
        "status": replay["status"],
    }
