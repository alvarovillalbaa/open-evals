"""Run and replay a release comparison with a trusted, pinned local wheel."""

from __future__ import annotations

import json
import re
import subprocess
import sys
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from ..artifacts import RECORD_BYTES

_WHEEL_BYTES = 2 * 1024 * 1024
_SHA256 = re.compile(r"[a-f0-9]{64}")
_LAUNCH = (
    "import runpy, sys; "
    "sys.path.insert(0, sys.argv.pop(1)); "
    "runpy.run_module('open_evals_engine', run_name='__main__')"
)


def _run_engine(
    wheel: Path, command: str, value: dict[str, Any], statuses: tuple[int, ...]
) -> tuple[int, dict[str, Any]]:
    try:
        completed = subprocess.run(
            [sys.executable, "-I", "-S", "-B", "-c", _LAUNCH, str(wheel), command, "-"],
            input=json.dumps(
                value,
                allow_nan=False,
                default=str,
                ensure_ascii=False,
                separators=(",", ":"),
                sort_keys=True,
            ).encode("utf-8"),
            capture_output=True,
            cwd=wheel.parent,
            env={},
            timeout=15,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise ValueError("Could not execute the pinned Open Evals engine") from exc
    if completed.returncode not in statuses or len(completed.stdout) > RECORD_BYTES:
        raise ValueError("The pinned Open Evals engine did not complete the comparison")
    try:
        result = json.loads(completed.stdout)
    except (ValueError, RecursionError) as exc:
        raise ValueError(
            "The pinned Open Evals engine returned invalid evidence"
        ) from exc
    if not isinstance(result, dict):
        raise ValueError("The pinned Open Evals engine returned invalid evidence")
    return completed.returncode, result


def _read_calibration(path: Path) -> dict[str, Any]:
    def unique(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        value = dict(pairs)
        if len(value) != len(pairs):
            raise ValueError("Calibration input contains duplicate JSON keys")
        return value

    try:
        if not path.is_file():
            raise OSError("expected a regular file")
        with path.open("rb") as handle:
            raw = handle.read(RECORD_BYTES + 1)
    except OSError as exc:
        raise ValueError(
            "Could not read the private Open Evals calibration input"
        ) from exc
    if len(raw) > RECORD_BYTES:
        raise ValueError("Open Evals calibration input exceeds the byte limit")
    try:
        value = json.loads(raw.decode("utf-8"), object_pairs_hook=unique)
    except (UnicodeError, json.JSONDecodeError, RecursionError) as exc:
        raise ValueError("Open Evals calibration input must be valid UTF-8 JSON") from exc
    if not isinstance(value, dict):
        raise ValueError("Open Evals calibration input must be an object")
    return value


def compare_with_pinned_engine(
    *,
    plan: dict[str, Any],
    wheel: Path,
    wheel_sha256: str,
    calibration_plan_sha256: str | None = None,
    calibration_input: Path | None = None,
) -> dict[str, Any]:
    """Execute and verify the authorized plan without installing the wheel.

    The caller supplies a wheel from a trusted source and its independently
    retained digest. The interpreter loads the staged, digest-checked bytes.
    """
    if calibration_plan_sha256 is None and calibration_input is not None:
        raise ValueError("Open Evals calibration requires the retained plan SHA-256")
    if calibration_plan_sha256 is not None and (
        not isinstance(calibration_plan_sha256, str)
        or not _SHA256.fullmatch(calibration_plan_sha256)
    ):
        raise ValueError("Open Evals requires an exact calibration plan SHA-256")
    calibration = (
        _read_calibration(calibration_input) if calibration_input is not None else None
    )
    if not isinstance(wheel_sha256, str) or not _SHA256.fullmatch(wheel_sha256):
        raise ValueError("Open Evals requires an exact wheel SHA-256")
    if wheel.suffix != ".whl" or not wheel.is_file():
        raise ValueError("Open Evals requires a regular local wheel file")
    try:
        with wheel.open("rb") as source:
            raw = source.read(_WHEEL_BYTES + 1)
    except OSError as exc:
        raise ValueError("Could not read the pinned Open Evals wheel") from exc
    if len(raw) > _WHEEL_BYTES or sha256(raw).hexdigest() != wheel_sha256:
        raise ValueError("The Open Evals wheel does not match the approved SHA-256")

    try:
        with TemporaryDirectory(prefix="open-evals-pinned-comparison-") as directory:
            staged = Path(directory) / "engine.whl"
            staged.write_bytes(raw)
            if calibration_plan_sha256 is None:
                expected_plan = plan
                status, record = _run_engine(staged, "release-compare", plan, (0, 3))
                report = record.get("report")
                if not isinstance(report, dict) or report.get("passed") is not (
                    status == 0
                ):
                    raise ValueError(
                        "The Open Evals comparison returned an inconsistent verdict"
                    )
                verify_command, verification = "release-verify", record
            else:
                _, prepared = _run_engine(
                    staged,
                    "release-projected-plan",
                    {
                        "comparison_plan": plan,
                        "calibration_plan_fingerprint": calibration_plan_sha256,
                    },
                    (0,),
                )
                expected_plan = prepared["plan"]
                sources = {**prepared["sources"], "calibration": calibration}
                status, record = _run_engine(
                    staged,
                    "release-source-compare",
                    {"plan": expected_plan, "sources": sources},
                    (0, 3),
                )
                verify_command = "release-source-verify"
                verification = {
                    "record": record,
                    "sources": sources,
                    "expected_plan_fingerprint": prepared["plan_fingerprint"],
                }
            decision = "pass" if status == 0 else "fail"
            if (
                record.get("plan") != expected_plan
                or record.get("decision") != decision
            ):
                raise ValueError(
                    "The Open Evals comparison does not match the authorized plan"
                )
            _, receipt = _run_engine(staged, verify_command, verification, (0,))
    except OSError as exc:
        raise ValueError("Could not stage the pinned Open Evals wheel") from exc
    fingerprint = record.get("fingerprint")
    if (
        not isinstance(fingerprint, str)
        or not _SHA256.fullmatch(fingerprint)
        or receipt.get("verified") is not True
        or receipt.get("fingerprint") != fingerprint
        or receipt.get("decision") != decision
    ):
        raise ValueError("The Open Evals comparison could not be verified")
    return record
