"""Run a trusted, locally configured Promptfoo instrument."""

from __future__ import annotations

import json
import os
import signal
import subprocess
import tempfile
import time
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any, TextIO

from .promptfoo_capabilities import PromptfooCapabilityError, stable_promptfoo_release

from .promptfoo_results import (
    extract_usage_summary,
    output_items_from_promptfoo_results,
)

PROMPTFOO_RESULT_FAILURE_EXIT_CODE = 100
_LOG_CHARS = 8000


def prepare_promptfoo_run_directory(path: Path) -> Path:
    """Reserve a directory without overwriting a previous attempt's evidence."""
    try:
        path.mkdir(parents=True)
    except FileExistsError:
        return Path(tempfile.mkdtemp(prefix="attempt-", dir=path))
    return path


def _tail(stream: TextIO) -> str:
    stream.seek(0)
    tail = ""
    while chunk := stream.read(_LOG_CHARS):
        tail = (tail + chunk)[-_LOG_CHARS:]
    return tail


def _stop(process: subprocess.Popen) -> None:
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait()


def _runtime_version(
    executable: Sequence[str], cwd: Path, env: Mapping[str, str]
) -> str:
    with tempfile.TemporaryFile() as stream:
        process = subprocess.Popen(
            [*executable, "--version"],
            cwd=cwd,
            env={
                **env,
                "PROMPTFOO_DISABLE_TELEMETRY": "true",
                "PROMPTFOO_DISABLE_UPDATE": "true",
            },
            stdin=subprocess.DEVNULL,
            stdout=stream,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        try:
            status = process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            _stop(process)
            raise
        stream.seek(0)
        raw = stream.read(129)
    if status != 0 or len(raw) > 128:
        raise PromptfooCapabilityError("Promptfoo CLI did not report a version")
    observed = raw.decode("ascii").strip()
    stable_promptfoo_release(observed)
    return observed


def run_promptfoo(
    executable: Sequence[str],
    *,
    run_dir: Path,
    config_text: str,
    cwd: Path,
    env: Mapping[str, str],
    cache_enabled: bool,
    tags: Mapping[str, str],
    expected_version: str | None = None,
    on_process_started: Callable[[int], None] | None = None,
    should_cancel: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Run one attempt using the host's executable, config, and environment."""
    if not executable or isinstance(executable, (str, bytes)):
        raise ValueError("Promptfoo executable must be a non-empty argument sequence")
    config_path = run_dir / "promptfooconfig.yaml"
    result_path = run_dir / "promptfoo-results.json"
    paths = {"config_path": str(config_path), "result_path": str(result_path)}
    version_evidence = {}
    if expected_version is not None:
        stable_promptfoo_release(expected_version)
        version_evidence["expected_promptfoo_version"] = expected_version
        try:
            observed = _runtime_version(executable, cwd, env)
        except (
            OSError,
            subprocess.TimeoutExpired,
            UnicodeError,
            PromptfooCapabilityError,
        ):
            return {
                **paths,
                **version_evidence,
                "status": "failed",
                "error": "promptfoo_runtime_version_unavailable",
            }
        version_evidence["runtime_promptfoo_version"] = observed
        if observed != expected_version:
            return {
                **paths,
                **version_evidence,
                "status": "failed",
                "error": "promptfoo_runtime_version_mismatch",
            }
    # An exclusive write also rejects accidental reuse of a claimed directory.
    with config_path.open("x", encoding="utf-8") as config_file:
        config_file.write(config_text)
    command = [
        *executable,
        "eval",
        "-c",
        str(config_path),
        *(["--no-cache"] if not cache_enabled else []),
        "--no-progress-bar",
        "--no-table",
        "--no-share",
        "-o",
        str(result_path),
    ]
    for name, value in tags.items():
        command.extend(("--tag", f"{name}={value}"))

    cancelled = False
    with (
        (run_dir / "promptfoo.stdout.log").open("w+", encoding="utf-8") as out,
        (run_dir / "promptfoo.stderr.log").open("w+", encoding="utf-8") as err,
    ):
        process = subprocess.Popen(
            command,
            cwd=cwd,
            env=env,
            text=True,
            stdout=out,
            stderr=err,
            start_new_session=True,
        )
        try:
            if on_process_started is not None:
                on_process_started(process.pid)
            while process.poll() is None:
                if should_cancel is not None and should_cancel():
                    cancelled = True
                    break
                time.sleep(0.25)
        finally:
            if process.poll() is None:
                _stop(process)
            else:
                process.wait()
        receipt = {
            **paths,
            **version_evidence,
            "exit_code": process.returncode,
            "stdout": _tail(out),
            "stderr": _tail(err),
        }

    if cancelled:
        return {**receipt, "status": "canceled", "error": "manual_cancel"}
    if process.returncode not in (0, PROMPTFOO_RESULT_FAILURE_EXIT_CODE):
        return {**receipt, "status": "failed", "error": "promptfoo_eval_failed"}
    try:
        raw = json.loads(result_path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {**receipt, "status": "failed", "error": "promptfoo_results_missing"}
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        return {
            **receipt,
            "status": "failed",
            "error": f"promptfoo_results_invalid_json: {exc}",
        }
    return {
        **receipt,
        "status": "completed",
        "result_payload": raw,
        "output_items": output_items_from_promptfoo_results(
            raw, allow_positional_ids=False
        ),
        "usage": extract_usage_summary(raw),
    }
