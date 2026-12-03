"""Materialize verified Git pairs for an operator-owned evaluation runner."""

from __future__ import annotations

import json
import shutil
import tarfile
from collections.abc import Iterable
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryFile
from typing import Any, TypedDict

from .artifacts import ArtifactError, _fields, _fingerprint, _identifier
from .repository_behavior import (
    BehaviorFingerprintError,
    _DIGEST,
    _exact_commit,
    _git,
    _source_path,
    _source_selectors,
    filesystem_tree_checksum,
    git_blob,
    git_tracked_files,
    read_repository_pair,
    repository_sources_overlap,
    resolve_commit,
    verify_repository_pair,
)

RECEIPT_SCHEMA = "open-evals-repository-staged-pair-v1"
_INSTRUMENT_REQUEST = "open-evals-staged-instrument-request-v1"
_INSTRUMENT_RECEIPT = "open-evals-staged-instrument-receipt-v1"
_ENGINE_PIN_BYTES = 128 * 1024
EXECUTION_REQUEST_SCHEMA = "open-evals-repository-execution-request-v1"
GIT_ORDER_EXECUTION_REQUEST_SCHEMA = "open-evals-repository-execution-request-v2"
EXECUTION_RECEIPT_SCHEMA = "open-evals-repository-staged-execution-v1"


class RepositoryExecutionPins(TypedDict):
    evaluation_execution_id: str
    behavior_commit: str
    instrument_commit: str
    behavior_checksum: str


@dataclass(frozen=True)
class RepositoryExecutionScope:
    """Host-selected paths for verifying a single pinned evaluation execution."""

    target: str
    behavior_sources: tuple[str, ...]
    instrument_sources: tuple[str, ...]
    receipt_path: str
    engine_pin_path: str
    vendored_engine_path: str | None = None
    require_wheel_receipt: bool = False
    instrument_git_order: bool = False


def wheel_bound_instrument_checksum(
    repository_checksum: str, pin_checksum: str, engine_source: str
) -> str:
    binding = f"repository={repository_checksum}\npin={pin_checksum}\nengine={engine_source}\n"
    return sha256(binding.encode()).hexdigest()


def staged_instrument_identity(
    root: Path,
    sources: Iterable[str],
    *,
    engine_pin_path: str,
    vendored_engine_path: str | None = None,
    require_wheel_receipt: bool = False,
    git_order: bool = False,
) -> dict[str, str]:
    """Bind the staged evaluator source files and the installed engine to one digest."""
    pin_path = root / _source_path(engine_pin_path)
    if pin_path.is_symlink() or not pin_path.resolve().is_relative_to(root.resolve()):
        raise BehaviorFingerprintError(
            "The evaluator engine pin must be a repository file"
        )
    repository_checksum = filesystem_tree_checksum(root, sources, git_order=git_order)
    if not pin_path.exists():
        if require_wheel_receipt:
            raise BehaviorFingerprintError("The evaluator engine pin is missing")
        return {"instrument_checksum": repository_checksum}
    if (
        vendored_engine_path is not None
        and (root / _source_path(vendored_engine_path)).exists()
    ) or not pin_path.is_file():
        raise BehaviorFingerprintError(
            "The evaluator instrument must select one engine source"
        )

    try:
        from .artifacts import parse_artifact
        from .distribution import verify_installed_engine

        with pin_path.open("rb") as handle:
            pin_bytes = handle.read(_ENGINE_PIN_BYTES + 1)
        pin = parse_artifact(pin_bytes, _ENGINE_PIN_BYTES)
        attestation = (
            verify_installed_engine(pin, require_wheel_receipt=True)
            if require_wheel_receipt
            else verify_installed_engine(pin)
        )
    except (ImportError, OSError, ValueError) as exc:
        raise BehaviorFingerprintError(
            "The installed Open Evals engine does not match the candidate pin"
        ) from exc

    engine_source = attestation["source_sha256"]
    pin_checksum = sha256(pin_bytes).hexdigest()
    return {
        "instrument_checksum": wheel_bound_instrument_checksum(
            repository_checksum, pin_checksum, engine_source
        ),
        "engine_source_sha256": engine_source,
        "engine_wheel_sha256": pin["wheel_sha256"],
    }


def verify_staged_instrument(value: Any, *, destination: Path) -> dict[str, str]:
    """Recompute a pinned instrument identity from an operator-owned local tree."""
    fields = {"schema", "sources", "engine_pin_path", "expected_instrument_checksum"}
    request = _fields(value, fields, fields | {"vendored_engine_path"})
    if request["schema"] != _INSTRUMENT_REQUEST:
        raise ArtifactError("unsupported_staged_instrument_request")
    sources = request["sources"]
    if len(_source_selectors(sources)) != len(sources):
        raise ArtifactError("duplicate_staged_instrument_source")
    if destination.is_symlink() or not destination.is_dir():
        raise ArtifactError("staged_instrument_directory_missing")
    for source in sources:
        _safe_overlay_path(destination, source)
    _safe_overlay_path(destination, request["engine_pin_path"])
    identity = staged_instrument_identity(
        destination,
        sources,
        engine_pin_path=request["engine_pin_path"],
        vendored_engine_path=request.get("vendored_engine_path"),
        require_wheel_receipt=True,
    )
    if identity["instrument_checksum"] != request["expected_instrument_checksum"]:
        raise ArtifactError("staged_instrument_checksum_mismatch")
    return {"schema": _INSTRUMENT_RECEIPT, **identity}


def export_repository_tree(root: Path, commit: str, *, repo_root: Path) -> None:
    """Extract committed candidate scaffolding into an empty, private directory."""
    if root.is_symlink() or not root.is_dir() or any(root.iterdir()):
        raise BehaviorFingerprintError("Repository export requires an empty directory")
    with TemporaryFile() as archive:
        _git(
            "archive",
            "--format=tar",
            _exact_commit(commit),
            repo_root=repo_root,
            output=archive,
        )
        archive.seek(0)
        try:
            with tarfile.open(fileobj=archive) as contents:
                contents.extractall(root, filter="data")
        except tarfile.TarError as exc:
            raise BehaviorFingerprintError("Invalid repository archive") from exc


def _safe_overlay_path(root: Path, relative: str) -> Path:
    output = root / _source_path(relative)
    path = output
    while path != root:
        if path.is_symlink():
            raise BehaviorFingerprintError("Unsafe repository overlay path")
        path = path.parent
    return output


def overlay_repository_behavior(
    root: Path, commit: str, sources: Iterable[str], *, repo_root: Path
) -> None:
    """Replace the declared behavior exactly, preserving committed file modes."""
    if root.is_symlink() or not root.is_dir():
        raise BehaviorFingerprintError("Repository overlay requires a directory")
    # Clear all selections first so a missing nested selector cannot remove
    # a path restored through an enclosing selector.
    selectors = tuple(sources)
    for source in selectors:
        target = _safe_overlay_path(root, source)
        if target.is_dir():
            shutil.rmtree(target)
        elif target.exists():
            target.unlink()
    for source in selectors:
        for relative, mode in git_tracked_files(commit, source, repo_root=repo_root):
            if mode not in ("100644", "100755"):
                raise BehaviorFingerprintError(
                    "Behavior overlays require regular Git files"
                )
            output = _safe_overlay_path(root, relative)
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_bytes(git_blob(commit, relative, repo_root=repo_root))
            output.chmod(0o755 if mode == "100755" else 0o644)


def _execution_instrument(
    root: Path, scope: RepositoryExecutionScope
) -> dict[str, str]:
    return staged_instrument_identity(
        root,
        scope.instrument_sources,
        engine_pin_path=scope.engine_pin_path,
        vendored_engine_path=scope.vendored_engine_path,
        require_wheel_receipt=scope.require_wheel_receipt,
        git_order=scope.instrument_git_order,
    )


def verify_repository_execution(
    root: Path, *, scope: RepositoryExecutionScope, pins: RepositoryExecutionPins
) -> dict[str, str]:
    """Check a retained receipt against the run pins and actual staged bytes."""
    try:
        path = _safe_overlay_path(root, scope.receipt_path)
        receipt = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise BehaviorFingerprintError(
            "CI evaluation requires a staged repository execution"
        ) from exc
    if not isinstance(receipt, dict) or any(
        receipt.get(key) != value for key, value in pins.items()
    ):
        raise BehaviorFingerprintError(
            "Repository execution receipt does not match the pinned run"
        )
    behavior = filesystem_tree_checksum(root, scope.behavior_sources, slug=scope.target)
    instrument = _execution_instrument(root, scope)
    if behavior != pins["behavior_checksum"] or any(
        receipt.get(key) != value for key, value in instrument.items()
    ):
        raise BehaviorFingerprintError("Repository execution source bytes changed")
    return {**pins, **instrument, "mode": "registered_behavior_overlay"}


def stage_repository_execution(
    root: Path,
    *,
    repo_root: Path,
    scope: RepositoryExecutionScope,
    pins: RepositoryExecutionPins,
) -> dict[str, str]:
    """Stage one host-authorized run in a private, empty directory."""
    instrument_commit = resolve_commit(pins["instrument_commit"], repo_root=repo_root)
    behavior_commit = resolve_commit(pins["behavior_commit"], repo_root=repo_root)
    if repository_sources_overlap(
        scope.behavior_sources, (*scope.instrument_sources, scope.engine_pin_path)
    ):
        raise BehaviorFingerprintError(
            "Target behavior overlaps the evaluator instrument"
        )
    try:
        export_repository_tree(root, instrument_commit, repo_root=repo_root)
    except BehaviorFingerprintError as exc:
        raise BehaviorFingerprintError("Repository source staging failed") from exc
    instrument = _execution_instrument(root, scope)
    try:
        overlay_repository_behavior(
            root, behavior_commit, scope.behavior_sources, repo_root=repo_root
        )
    except BehaviorFingerprintError as exc:
        raise BehaviorFingerprintError("Repository source staging failed") from exc
    receipt = {
        **pins,
        "behavior_commit": behavior_commit,
        "instrument_commit": instrument_commit,
        **instrument,
    }
    try:
        with _safe_overlay_path(root, scope.receipt_path).open(
            "x", encoding="utf-8"
        ) as handle:
            json.dump(receipt, handle)
    except FileExistsError as exc:
        raise BehaviorFingerprintError(
            "Staging already contains an execution receipt"
        ) from exc
    return verify_repository_execution(root, scope=scope, pins=pins)


def _read_execution_request(
    value: Any,
) -> tuple[RepositoryExecutionScope, RepositoryExecutionPins]:
    fields = {"schema", "scope", "pins"}
    request = _fields(value, fields, fields)
    git_order = request["schema"] == GIT_ORDER_EXECUTION_REQUEST_SCHEMA
    if not git_order and request["schema"] != EXECUTION_REQUEST_SCHEMA:
        raise ArtifactError("unsupported_repository_execution_request")
    scope_fields = {
        "target",
        "behavior_sources",
        "instrument_sources",
        "receipt_path",
        "engine_pin_path",
    }
    choices = _fields(
        request["scope"],
        scope_fields,
        scope_fields | {"vendored_engine_path", "require_wheel_receipt"},
    )
    for name in ("behavior_sources", "instrument_sources"):
        if len(_source_selectors(choices[name])) != len(choices[name]):
            raise ArtifactError("duplicate_repository_execution_source")
    receipt_path = _source_path(choices["receipt_path"])
    engine_pin_path = _source_path(choices["engine_pin_path"])
    vendored = (
        _source_path(choices["vendored_engine_path"])
        if "vendored_engine_path" in choices
        else None
    )
    require_wheel = choices.get("require_wheel_receipt", False)
    if not isinstance(require_wheel, bool):
        raise ArtifactError("invalid_repository_execution_wheel_requirement")
    if git_order and not require_wheel:
        raise ArtifactError("repository_execution_wheel_receipt_required")
    behavior = tuple(choices["behavior_sources"])
    instrument = tuple(choices["instrument_sources"])
    protected = (*instrument, engine_pin_path)
    if vendored is not None:
        protected += (vendored,)
    if repository_sources_overlap(behavior, protected):
        raise ArtifactError("repository_execution_overlapping_sources")
    if repository_sources_overlap((receipt_path,), (*behavior, *protected)):
        raise ArtifactError("repository_execution_overlapping_receipt_path")
    scope = RepositoryExecutionScope(
        target=_identifier(choices["target"]),
        behavior_sources=behavior,
        instrument_sources=instrument,
        receipt_path=receipt_path,
        engine_pin_path=engine_pin_path,
        vendored_engine_path=vendored,
        require_wheel_receipt=require_wheel,
        instrument_git_order=git_order,
    )
    pin_fields = {
        "evaluation_execution_id",
        "behavior_commit",
        "instrument_commit",
        "behavior_checksum",
    }
    pin = _fields(request["pins"], pin_fields, pin_fields)
    checksum = pin["behavior_checksum"]
    if not isinstance(checksum, str) or not _DIGEST.fullmatch(checksum):
        raise ArtifactError("invalid_repository_execution_behavior_checksum")
    return scope, {
        "evaluation_execution_id": _identifier(pin["evaluation_execution_id"]),
        "behavior_commit": _exact_commit(pin["behavior_commit"]),
        "instrument_commit": _exact_commit(pin["instrument_commit"]),
        "behavior_checksum": checksum,
    }


def _execution_record(request: Any, execution: dict[str, str]) -> dict[str, Any]:
    body = {
        "schema": EXECUTION_RECEIPT_SCHEMA,
        "request_fingerprint": _fingerprint(request),
        "execution": execution,
    }
    return {**body, "fingerprint": _fingerprint(body)}


def stage_repository_execution_request(
    value: Any, *, repo_root: Path, destination: Path
) -> dict[str, Any]:
    """Stage one execution and return a portable receipt to keep independently."""
    scope, pins = _read_execution_request(value)
    destination.mkdir(mode=0o700)
    try:
        execution = stage_repository_execution(
            destination, repo_root=repo_root, scope=scope, pins=pins
        )
        return _execution_record(value, execution)
    except BaseException:
        shutil.rmtree(destination)
        raise


def read_repository_execution_proof(
    value: Any,
) -> tuple[RepositoryExecutionScope, RepositoryExecutionPins, dict[str, Any]]:
    """Read a retained receipt against its request and independently held pin."""
    fields = {"request", "receipt", "expected_fingerprint"}
    proof = _fields(value, fields, fields)
    request = proof["request"]
    scope, pins = _read_execution_request(request)
    fields = {"schema", "request_fingerprint", "execution", "fingerprint"}
    receipt = _fields(proof["receipt"], fields, fields)
    expected_fingerprint = proof["expected_fingerprint"]
    if (
        not isinstance(receipt["execution"], dict)
        or receipt["fingerprint"] != expected_fingerprint
        or receipt != _execution_record(request, receipt["execution"])
    ):
        raise ArtifactError("repository_execution_receipt_pin_mismatch")
    return scope, pins, receipt


def verify_staged_repository_execution(
    value: Any, *, destination: Path
) -> dict[str, Any]:
    """Verify a staged copy against a receipt fingerprint held outside that copy."""
    scope, pins, receipt = read_repository_execution_proof(value)
    if destination.is_symlink() or not destination.is_dir():
        raise ArtifactError("repository_staged_execution_missing")
    execution = verify_repository_execution(destination, scope=scope, pins=pins)
    replay = _execution_record(value["request"], execution)
    if replay != receipt:
        raise ArtifactError("repository_staged_execution_mismatch")
    return replay


def verify_staged_repository_pair(value: Any, *, destination: Path) -> dict[str, Any]:
    """Read local staged bytes and make arm receipts for the release planner."""
    fields = {"plan", "expected_fingerprint"}
    request = _fields(value, fields, fields)
    pair = read_repository_pair(request["plan"], request["expected_fingerprint"])
    if pair["status"] != "ready":
        raise ArtifactError("repository_pair_behavior_unchanged")
    if destination.is_symlink() or not destination.is_dir():
        raise ArtifactError("repository_staged_pair_missing")
    arms = {}
    for side in ("baseline", "candidate"):
        root = destination / side
        if root.is_symlink() or not root.is_dir():
            raise ArtifactError("repository_staged_arm_missing")
        for name in (*pair["behavior_sources"], *pair["instrument_sources"]):
            _safe_overlay_path(root, name)
        behavior = filesystem_tree_checksum(
            root, pair["behavior_sources"], slug=pair["target"]
        )
        instrument = filesystem_tree_checksum(
            root, pair["instrument_sources"], git_order=True
        )
        if behavior != pair[side]["behavior_checksum"]:
            raise ArtifactError("repository_staged_behavior_mismatch")
        if instrument != pair["instrument_checksum"]:
            raise ArtifactError("repository_staged_instrument_mismatch")
        arms[side] = {
            "behavior_commit": pair[side]["commit"],
            "behavior_checksum": behavior,
            "instrument_commit": pair["candidate"]["commit"],
            "instrument_checksum": instrument,
        }
    return {
        "schema": RECEIPT_SCHEMA,
        "repository_pair_fingerprint": pair["fingerprint"],
        **arms,
    }


def stage_repository_pair(
    value: Any, *, repo_root: Path, destination: Path
) -> dict[str, Any]:
    """Export a verified, changed Git pair without running repository code."""
    verified = verify_repository_pair(value, repo_root=repo_root)
    if verified["status"] != "ready":
        raise ArtifactError("repository_pair_behavior_unchanged")
    pair = value["plan"]
    destination.mkdir(mode=0o700)
    try:
        for side in ("baseline", "candidate"):
            root = destination / side
            root.mkdir(mode=0o700)
            export_repository_tree(
                root, pair["candidate"]["commit"], repo_root=repo_root
            )
            overlay_repository_behavior(
                root,
                pair[side]["commit"],
                pair["behavior_sources"],
                repo_root=repo_root,
            )
        return verify_staged_repository_pair(value, destination=destination)
    except BaseException:
        shutil.rmtree(destination)
        raise
