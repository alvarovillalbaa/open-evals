"""Pin and attest source or installed engine runtimes."""

from __future__ import annotations

import base64
import csv
import io
import re
import stat
import sys
import tomllib
from email.parser import BytesParser
from hashlib import sha256
from importlib import metadata
from pathlib import Path
from urllib.parse import unquote, urlsplit
from zipfile import BadZipFile, ZipFile

from . import __file__ as package_file
from . import __version__
from .artifacts import ArtifactError, encode_artifact, parse_artifact

DISTRIBUTION = "open-evals-engine"
NAMESPACE = "open_evals_engine"
PIN_SCHEMA = "open-evals-engine-wheel-pin-v1"
SOURCE_LOCK_SCHEMA = "open-evals-engine-source-lock-v1"
SOURCE_LOCK_ENV = "OPEN_EVALS_ENGINE_RUNTIME_SOURCE_LOCK_SHA256"
SOURCE_LOCK_EXIT = 78
_MAX_ARCHIVE = 4 * 1024 * 1024
_MAX_CONTENT = 8 * 1024 * 1024
_MAX_FILES = 256
_MAX_DIRECT_URL_BYTES = 64 * 1024
_MODULE = re.compile(r"(?:[a-zA-Z_][a-zA-Z_0-9]*/)*[a-zA-Z_][a-zA-Z_0-9]*\.py")
_PIN = re.compile(r"[a-f0-9]{64}")
_VERSION = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9.+!_-]{0,63}")
_YAML_EXTRA = re.compile(r'''PyYAML(?:<7,>=6|>=6,<7);\s*extra\s*==\s*(["'])yaml\1''')


def _digest(raw: bytes) -> str:
    return sha256(raw).hexdigest()


def _wheel_content(raw: bytes, members: dict[str, bytes]):
    dist = [
        name.removesuffix("/METADATA")
        for name in members
        if name.endswith(".dist-info/METADATA")
    ]
    if len(dist) != 1:
        raise ArtifactError("engine_wheel_metadata_missing")
    info = dist[0]
    core_metadata = members[f"{info}/METADATA"]
    meta = BytesParser().parsebytes(core_metadata, headersonly=True)
    version = meta.get("Version")
    if (
        meta.get("Name") != DISTRIBUTION
        or not version
        or info != f"{NAMESPACE}-{version}.dist-info"
        or meta.get("Requires-Python") != ">=3.12"
    ):
        raise ArtifactError("engine_wheel_contract_mismatch")
    requires = meta.get_all("Requires-Dist", [])
    extras = meta.get_all("Provides-Extra", [])
    if (requires or extras) and (
        extras != ["yaml"]
        or len(requires) != 1
        or not _YAML_EXTRA.fullmatch(requires[0])
    ):
        raise ArtifactError("engine_wheel_contract_mismatch")
    wheel = BytesParser().parsebytes(
        members.get(f"{info}/WHEEL", b""), headersonly=True
    )
    if (
        wheel.get("Wheel-Version") != "1.0"
        or wheel.get("Root-Is-Purelib") != "true"
        or wheel.get_all("Tag") != ["py3-none-any"]
    ):
        raise ArtifactError("engine_wheel_contract_mismatch")
    record_name = f"{info}/RECORD"
    _verify_record(members, record_name)
    files = {
        name: _digest(payload)
        for name, payload in members.items()
        if name.startswith(f"{NAMESPACE}/")
    }
    if any(
        not name.startswith(f"{info}/") and not name.startswith(f"{NAMESPACE}/")
        for name in members
    ) or not _valid_files(files):
        raise ArtifactError("engine_wheel_contains_unexpected_files")
    return {
        "schema": PIN_SCHEMA,
        "distribution": DISTRIBUTION,
        "version": version,
        "wheel_sha256": _digest(raw),
        "metadata_sha256": _digest(core_metadata),
        "source_sha256": _digest(encode_artifact(files)),
        "files": files,
    }


def _valid_files(files: object) -> bool:
    return (
        isinstance(files, dict)
        and f"{NAMESPACE}/__init__.py" in files
        and len(files) <= _MAX_FILES
        and all(
            isinstance(name, str)
            and name.startswith(f"{NAMESPACE}/")
            and _MODULE.fullmatch(name.removeprefix(f"{NAMESPACE}/"))
            and isinstance(digest, str)
            and _PIN.fullmatch(digest)
            for name, digest in files.items()
        )
    )


def _verify_record(members: dict[str, bytes], record_name: str):
    try:
        entries = list(csv.reader(io.StringIO(members[record_name].decode("utf-8"))))
        if (
            len(entries) != len(members)
            or {entry[0] for entry in entries} != members.keys()
        ):
            raise ValueError()
        for name, fingerprint, size in entries:
            if name == record_name:
                if fingerprint or size:
                    raise ValueError()
                continue
            payload = members[name]
            digest = (
                base64.urlsafe_b64encode(sha256(payload).digest()).decode().rstrip("=")
            )
            if fingerprint != f"sha256={digest}" or size != str(len(payload)):
                raise ValueError()
    except (ValueError, IndexError, KeyError, UnicodeError, csv.Error) as exc:
        raise ArtifactError("engine_wheel_record_mismatch") from exc


def pin_engine_wheel(path: Path) -> dict:
    """Read a bounded wheel without importing or extracting it."""
    if path.suffix != ".whl" or not path.is_file():
        raise ArtifactError("engine_wheel_file_required")
    with path.open("rb") as handle:
        raw = handle.read(_MAX_ARCHIVE + 1)
    if len(raw) > _MAX_ARCHIVE:
        raise ArtifactError("engine_wheel_too_large")
    try:
        with ZipFile(io.BytesIO(raw)) as archive:
            files = [item for item in archive.infolist() if not item.is_dir()]
            if (
                len(files) > _MAX_FILES
                or sum(item.file_size for item in files) > _MAX_CONTENT
                or len({item.filename for item in files}) != len(files)
                or any(
                    "\\" in item.filename
                    or any(part in {"", ".", ".."} for part in item.filename.split("/"))
                    or stat.S_ISLNK(item.external_attr >> 16)
                    or item.flag_bits & 1
                    for item in files
                )
            ):
                raise ArtifactError("invalid_engine_wheel_members")
            members = {item.filename: archive.read(item) for item in files}
    except (BadZipFile, NotImplementedError) as exc:
        raise ArtifactError("invalid_engine_wheel") from exc
    return _wheel_content(raw, members)


def _source_files(package: Path, *, invalid: str) -> dict[str, str]:
    if package.is_symlink() or not package.is_dir():
        raise ArtifactError(invalid)
    files = {}
    remaining = _MAX_CONTENT
    for path in sorted(package.rglob("*")):
        relative = path.relative_to(package)
        if "__pycache__" in relative.parts:
            continue
        if path.is_symlink():
            raise ArtifactError(invalid)
        if path.is_dir():
            continue
        if (
            not path.is_file()
            or not _MODULE.fullmatch(relative.as_posix())
            or len(files) >= _MAX_FILES
        ):
            raise ArtifactError(invalid)
        with path.open("rb") as handle:
            content = handle.read(remaining + 1)
        remaining -= len(content)
        if remaining < 0:
            raise ArtifactError(invalid)
        files[f"{NAMESPACE}/{relative.as_posix()}"] = _digest(content)
    if not _valid_files(files):
        raise ArtifactError(invalid)
    return files


def pin_engine_source(project: Path) -> dict:
    """Lock the exact package modules and build inputs without building a wheel."""
    invalid = "invalid_engine_source_project"
    assets = {}
    for name in ("pyproject.toml", "README.md"):
        path = project / name
        if path.is_symlink() or not path.is_file():
            raise ArtifactError(invalid)
        with path.open("rb") as handle:
            payload = handle.read(1_048_577)
        if not payload or len(payload) > 1_048_576:
            raise ArtifactError(invalid)
        assets[name] = payload
    try:
        config = tomllib.loads(assets["pyproject.toml"].decode("utf-8"))["project"]
        version = config["version"]
    except (KeyError, TypeError, UnicodeError, tomllib.TOMLDecodeError) as exc:
        raise ArtifactError(invalid) from exc
    if (
        config.get("name") != DISTRIBUTION
        or not isinstance(version, str)
        or not _VERSION.fullmatch(version)
        or config.get("requires-python") != ">=3.12"
        or config.get("dependencies") != []
        or config.get("readme") != "README.md"
        or (project / "src").is_symlink()
    ):
        raise ArtifactError(invalid)
    files = _source_files(project / "src" / NAMESPACE, invalid=invalid)
    return {
        "schema": SOURCE_LOCK_SCHEMA,
        "distribution": DISTRIBUTION,
        "version": version,
        "source_sha256": _digest(encode_artifact(files)),
        "files": files,
        "build_inputs": {name: _digest(content) for name, content in assets.items()},
    }


def _read_source_lock(lock: object) -> dict:
    fields = {
        "schema",
        "distribution",
        "version",
        "source_sha256",
        "files",
        "build_inputs",
    }
    if (
        not isinstance(lock, dict)
        or lock.keys() != fields
        or lock["schema"] != SOURCE_LOCK_SCHEMA
        or lock["distribution"] != DISTRIBUTION
        or not isinstance(lock["version"], str)
        or not _VERSION.fullmatch(lock["version"])
        or not _valid_files(lock["files"])
        or _digest(encode_artifact(lock["files"])) != lock["source_sha256"]
        or not isinstance(lock["build_inputs"], dict)
        or lock["build_inputs"].keys() != {"pyproject.toml", "README.md"}
        or any(
            not isinstance(pin, str) or not _PIN.fullmatch(pin)
            for pin in lock["build_inputs"].values()
        )
    ):
        raise ArtifactError("invalid_engine_source_lock")
    return lock


def match_engine_wheel(lock: object, wheel: Path) -> dict:
    """Return the install pin only when the archive matches the frozen source."""
    lock = _read_source_lock(lock)
    pin = pin_engine_wheel(wheel)
    if any(pin[key] != lock[key] for key in ("version", "source_sha256", "files")):
        raise ArtifactError("engine_wheel_source_lock_mismatch")
    return pin


def _verify_module_origins(package: Path, files: dict[str, str]) -> None:
    pinned_paths = {package.parent / name for name in files}
    for name, module in tuple(sys.modules.items()):
        if name != NAMESPACE and not name.startswith(f"{NAMESPACE}."):
            continue
        path = getattr(module, "__file__", None)
        if path is None or Path(path).resolve() not in pinned_paths:
            raise ArtifactError("engine_import_origin_mismatch")


def verify_engine_source(lock: object) -> dict:
    """Check the imported source tree against a complete lock or its digest."""
    if isinstance(lock, str):
        if not _PIN.fullmatch(lock):
            raise ArtifactError("invalid_engine_source_lock")
        expected = lock
    else:
        expected = _digest(encode_artifact(_read_source_lock(lock)))
    package = Path(package_file).absolute().parent
    project = package.parent.parent
    if package.parent.name != "src":
        raise ArtifactError("engine_source_import_origin_mismatch")
    current = pin_engine_source(project)
    actual = _digest(encode_artifact(current))
    if actual != expected or current["version"] != __version__:
        raise ArtifactError("engine_source_lock_mismatch")
    _verify_module_origins(package.resolve(), current["files"])
    return {
        "verified": True,
        "version": current["version"],
        "source_sha256": current["source_sha256"],
        "source_lock_sha256": actual,
        "origin": str(package.resolve()),
    }


def _verify_wheel_receipt(path: Path, expected: str) -> None:
    invalid = "engine_installed_wheel_receipt_invalid"
    try:
        with path.open("rb") as handle:
            receipt = parse_artifact(
                handle.read(_MAX_DIRECT_URL_BYTES + 1), _MAX_DIRECT_URL_BYTES
            )
        if not isinstance(receipt, dict) or receipt.keys() != {"url", "archive_info"}:
            raise ValueError()
        archive, url = receipt["archive_info"], receipt["url"]
        if not isinstance(archive, dict) or not isinstance(url, str):
            raise ValueError()
        origin = urlsplit(url)
        if not origin.scheme or not unquote(origin.path).endswith(".whl"):
            raise ValueError()
        hashes = archive.get("hashes", {})
        if not isinstance(hashes, dict):
            raise ValueError()
        wheel_sha256 = hashes.get("sha256")
        if "hash" in archive:
            legacy = archive["hash"]
            if not isinstance(legacy, str) or "=" not in legacy:
                raise ValueError()
            algorithm, digest = legacy.split("=", 1)
            if (
                not algorithm
                or not digest
                or ("hashes" in archive and hashes.get(algorithm) != digest)
            ):
                raise ValueError()
            if algorithm == "sha256":
                wheel_sha256 = digest
        if not isinstance(wheel_sha256, str) or not _PIN.fullmatch(wheel_sha256):
            raise ValueError()
    except FileNotFoundError as exc:
        raise ArtifactError("engine_installed_wheel_receipt_missing") from exc
    except ValueError as exc:
        raise ArtifactError(invalid) from exc
    if wheel_sha256 != expected:
        raise ArtifactError("engine_installed_wheel_mismatch")


def verify_installed_engine(
    pin: object, *, require_wheel_receipt: bool = False
) -> dict:
    """Check loaded source and, when requested, the installer's wheel receipt."""
    hashes = ("wheel_sha256", "metadata_sha256", "source_sha256")
    if (
        not isinstance(pin, dict)
        or pin.keys() != {"schema", "distribution", "version", "files", *hashes}
        or pin["schema"] != PIN_SCHEMA
        or pin["distribution"] != DISTRIBUTION
        or pin["version"] != __version__
        or any(
            not isinstance(pin[key], str) or not _PIN.fullmatch(pin[key])
            for key in hashes
        )
        or not _valid_files(pin["files"])
        or _digest(encode_artifact(pin["files"])) != pin["source_sha256"]
    ):
        raise ArtifactError("invalid_engine_wheel_pin")
    try:
        installed = metadata.distribution(DISTRIBUTION)
    except metadata.PackageNotFoundError as exc:
        raise ArtifactError("engine_distribution_not_installed") from exc
    origin = Path(package_file).resolve().parent
    expected = Path(installed.locate_file(NAMESPACE)).resolve()
    if (
        origin != expected
        or installed.version != pin["version"]
        or not expected.is_dir()
    ):
        raise ArtifactError("engine_import_origin_mismatch")
    metadata_file = next(
        (
            item
            for item in installed.files or ()
            if item.name == "METADATA" and item.parent.name.endswith(".dist-info")
        ),
        None,
    )
    if (
        metadata_file is None
        or _digest(Path(installed.locate_file(metadata_file)).read_bytes())
        != pin["metadata_sha256"]
    ):
        raise ArtifactError("engine_installed_metadata_mismatch")
    current = _source_files(expected, invalid="engine_installed_source_mismatch")
    if current != pin["files"]:
        raise ArtifactError("engine_installed_source_mismatch")
    _verify_module_origins(expected, current)
    provenance = {}
    if require_wheel_receipt:
        receipt = Path(
            installed.locate_file(metadata_file.with_name("direct_url.json"))
        )
        _verify_wheel_receipt(receipt, pin["wheel_sha256"])
        provenance["wheel_sha256"] = pin["wheel_sha256"]
    return {
        "verified": True,
        "distribution": DISTRIBUTION,
        "version": installed.version,
        "source_sha256": pin["source_sha256"],
        "origin": str(expected),
        **provenance,
    }
