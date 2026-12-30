"""Run the operator-configured system verifier against an archived record."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

from .artifacts import ArtifactError

SYSTEM_REPLAY_TIMEOUT = 75


def verify_system_archive(
    executable: Path | None,
    timeout: float,
    command: str,
    raw: bytes,
    *,
    options: tuple[str, ...] = (),
) -> bytes:
    if executable is None:
        raise ArtifactError("release_evidence_system_verifier_required")
    if timeout <= 0:
        raise OSError("System release verification timed out")
    environment = {
        key: os.environ[key] for key in ("PATH", "PYTHONPATH") if key in os.environ
    }
    environment.update(OPEN_EVALS_PYTHON=sys.executable, PYTHONDONTWRITEBYTECODE="1")
    try:
        child = subprocess.run(
            [str(executable), "system", command, "-", *options],
            input=raw,
            capture_output=True,
            timeout=timeout,
            env=environment,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise OSError("System release verification timed out") from exc
    if child.returncode == 2:
        raise ArtifactError("release_evidence_system_replay_mismatch")
    if child.returncode != 0:
        raise OSError("System release verifier failed")
    return child.stdout
