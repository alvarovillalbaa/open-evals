"""Owner-controlled journal for deterministic scheduled suite occurrences."""

from __future__ import annotations

import os
import stat
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from secrets import token_hex
from time import time_ns
from typing import Any

from ..artifacts import PLAN_BYTES, ArtifactError, parse_artifact
from ..suites import execute_pinned_suite
from .release import _PIN, _bounded_source_artifact, _digest, _exact, _identity
from .suite_window import (
    OBSERVATION_BYTES,
    SNAPSHOT_SCHEMA,
    _timestamp,
    observe_suite_window,
    pin_suite_window_snapshot,
    prepare_suite_window,
)

_DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
_ENTRY_SCHEMA = "open-evals-scheduled-suite-journal-entry-v1"
_REQUEST = {"plan", "expected_plan_fingerprint"}
_ENTRY_LIMITS = {
    "registration": PLAN_BYTES,
    "claim": PLAN_BYTES,
    "completion": OBSERVATION_BYTES,
    "closure": PLAN_BYTES,
}


def _clock_ms() -> int:
    return time_ns() // 1_000_000


def _owner_controls(descriptor: int) -> bool:
    info = os.fstat(descriptor)
    return info.st_uid == os.geteuid() and not (info.st_mode & 0o022)


def _checked_directory(path: str | Path, *, parent: int | None = None) -> int:
    descriptor = os.open(path, _DIRECTORY, dir_fd=parent)
    if not _owner_controls(descriptor):
        os.close(descriptor)
        raise ArtifactError("scheduled_suite_requires_owner_controlled_directory")
    return descriptor


def validate_suite_window_journal(root: Path) -> None:
    """Check the worker's pre-provisioned journal directory."""
    os.close(_checked_directory(root))


@contextmanager
def _occurrence(root: Path, pin: str, *, create: bool = False) -> Iterator[int]:
    import fcntl

    directory = _checked_directory(root)
    try:
        if create:
            try:
                os.mkdir(pin, mode=0o700, dir_fd=directory)
            except FileExistsError:
                pass
            os.fsync(directory)
        try:
            journal = _checked_directory(pin, parent=directory)
        except FileNotFoundError as exc:
            raise ArtifactError("scheduled_suite_window_not_registered") from exc
        try:
            fcntl.flock(journal, fcntl.LOCK_EX)
            os.fsync(journal)
            yield journal
        finally:
            os.close(journal)
    finally:
        os.close(directory)


def _read(journal: int, pin: str, kind: str) -> dict | None:
    limit = _ENTRY_LIMITS[kind]
    try:
        descriptor = os.open(
            f"{kind}.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=journal
        )
    except FileNotFoundError:
        return None
    with os.fdopen(descriptor, "rb") as handle:
        if not stat.S_ISREG(os.fstat(descriptor).st_mode) or not _owner_controls(
            descriptor
        ):
            raise ArtifactError("invalid_scheduled_suite_journal_entry")
        entry = _exact(
            parse_artifact(handle.read(limit + 1), limit), {"body", "fingerprint"}
        )
    body = _exact(entry["body"], {"schema", "window_fingerprint", "kind", "value"})
    if (
        body["schema"] != _ENTRY_SCHEMA
        or body["window_fingerprint"] != pin
        or body["kind"] != kind
        or entry["fingerprint"] != _digest(body)
        or not isinstance(body["value"], dict)
    ):
        raise ArtifactError("invalid_scheduled_suite_journal_entry")
    return body["value"]


def _publish(journal: int, pin: str, kind: str, value: dict) -> None:
    body = {
        "schema": _ENTRY_SCHEMA,
        "window_fingerprint": pin,
        "kind": kind,
        "value": value,
    }
    data = _bounded_source_artifact(
        {"body": body, "fingerprint": _digest(body)}, _ENTRY_LIMITS[kind]
    )
    pending = f".pending-{token_hex(16)}"
    descriptor = os.open(
        pending, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=journal
    )
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.link(pending, f"{kind}.json", src_dir_fd=journal, dst_dir_fd=journal)
        os.fsync(journal)
    finally:
        os.unlink(pending, dir_fd=journal)


def _approved(request: dict) -> dict:
    window = prepare_suite_window(request["plan"])
    if (
        _identity(request["expected_plan_fingerprint"], _PIN)
        != window["plan_fingerprint"]
    ):
        raise ArtifactError("scheduled_suite_window_pin_mismatch")
    return window


def _registration(journal: int, window: dict) -> dict | None:
    entry = _read(journal, window["plan_fingerprint"], "registration")
    if entry is not None:
        _exact(entry, {"window", "registered_at_ms"})
        if (
            entry["window"] != window
            or _timestamp(entry["registered_at_ms"]) > window["plan"]["opens_at_ms"]
        ):
            raise ArtifactError("invalid_scheduled_suite_registration")
    return entry


def register_suite_window(
    value: Any, *, root: Path, clock_ms: Callable[[], int] = _clock_ms
) -> dict:
    """Register the approved occurrence before its opening, or return its receipt."""
    window = _approved(_exact(value, _REQUEST))
    pin = window["plan_fingerprint"]
    with _occurrence(root, pin, create=True) as journal:
        receipt = _registration(journal, window)
        if receipt is None:
            now = _timestamp(clock_ms())
            if now > window["plan"]["opens_at_ms"]:
                raise ArtifactError("scheduled_suite_registration_after_open")
            receipt = {"window": window, "registered_at_ms": now}
            _publish(journal, pin, "registration", receipt)
        return receipt


def _execution_state(journal: int, window: dict) -> tuple[dict | None, dict | None]:
    pin = window["plan_fingerprint"]
    claim = _read(journal, pin, "claim")
    completion = _read(journal, pin, "completion")
    if claim is not None:
        _exact(claim, {"request_fingerprint", "started_at_ms"})
        _identity(claim["request_fingerprint"], _PIN)
        started = _timestamp(claim["started_at_ms"])
        if not window["plan"]["opens_at_ms"] <= started < window["plan"]["due_at_ms"]:
            raise ArtifactError("invalid_scheduled_suite_claim")
    if completion is not None:
        _exact(completion, {"completed_at_ms", "suite"})
        if (
            claim is None
            or _timestamp(completion["completed_at_ms"]) < claim["started_at_ms"]
        ):
            raise ArtifactError("invalid_scheduled_suite_completion")
    return claim, completion


def run_suite_window(
    value: Any, *, root: Path, clock_ms: Callable[[], int] = _clock_ms
) -> dict:
    """Claim and execute the matching suite while its approved occurrence is open."""
    _bounded_source_artifact(value, OBSERVATION_BYTES)
    request = _exact(value, _REQUEST | {"suite"})
    window = _approved(request)
    pin = window["plan_fingerprint"]
    plan = window["plan"]
    suite = request["suite"]
    if not isinstance(suite, dict) or not isinstance(suite.get("plan"), dict):
        raise ArtifactError("invalid_scheduled_suite_request")
    if suite["plan"].get("suite_id") != plan["suite_id"]:
        raise ArtifactError("release_evidence_comparison_target_mismatch")
    request_pin = _digest(suite)
    with _occurrence(root, pin) as journal:
        if _registration(journal, window) is None:
            raise ArtifactError("scheduled_suite_window_not_registered")
        claim, completion = _execution_state(journal, window)
        if claim is not None and claim["request_fingerprint"] != request_pin:
            raise ArtifactError("scheduled_suite_claim_request_mismatch")
        if completion is not None:
            return completion
        if _read(journal, pin, "closure") is not None:
            raise ArtifactError("scheduled_suite_window_closed")

        def check_execution_time() -> int:
            now = _timestamp(clock_ms())
            if claim is not None and now < claim["started_at_ms"]:
                raise ArtifactError("scheduled_suite_clock_moved_backwards")
            if not plan["opens_at_ms"] <= now < plan["due_at_ms"]:
                raise ArtifactError("scheduled_suite_execution_outside_window")
            return now

        def start() -> None:
            nonlocal started
            started = check_execution_time()
            if claim is None:
                _publish(
                    journal,
                    pin,
                    "claim",
                    {
                        "request_fingerprint": request_pin,
                        "started_at_ms": started,
                    },
                )

        started = check_execution_time()
        record = execute_pinned_suite(
            suite,
            expected_plan_fingerprint=plan["suite_plan_fingerprint"],
            before_execution=start,
        )
        completed = _timestamp(clock_ms())
        if completed < started:
            raise ArtifactError("scheduled_suite_clock_moved_backwards")
        source = {
            "record": record,
            "expected_plan_fingerprint": record["plan_fingerprint"],
            "expected_record_fingerprint": record["fingerprint"],
        }
        if "sources" in suite:
            source["sources"] = suite["sources"]
        completion = {"completed_at_ms": completed, "suite": source}
        _publish(journal, pin, "completion", completion)
        return completion


def close_suite_window(
    value: Any, *, root: Path, clock_ms: Callable[[], int] = _clock_ms
) -> dict:
    """Persist the terminal checkpoint and replay its release observation."""
    window = _approved(_exact(value, _REQUEST))
    pin = window["plan_fingerprint"]
    with _occurrence(root, pin) as journal:
        if _registration(journal, window) is None:
            raise ArtifactError("scheduled_suite_window_not_registered")
        claim, completion = _execution_state(journal, window)
        closure = _read(journal, pin, "closure")
        if closure is not None:
            _exact(closure, {"closed_at_ms", "snapshot_fingerprint"})
        closed = _timestamp(clock_ms() if closure is None else closure["closed_at_ms"])
        if closed < window["plan"]["due_at_ms"]:
            raise ArtifactError("scheduled_suite_window_still_open")
        if claim is not None and completion is None:
            raise ArtifactError("scheduled_suite_execution_unconfirmed")
        snapshot = {
            "schema": SNAPSHOT_SCHEMA,
            "window_fingerprint": pin,
            "closed_at_ms": closed,
            "completion": completion,
        }
        snapshot_pin = pin_suite_window_snapshot(snapshot)["snapshot_fingerprint"]
        if closure is not None and closure["snapshot_fingerprint"] != snapshot_pin:
            raise ArtifactError("scheduled_suite_journal_snapshot_mismatch")
        record = observe_suite_window(
            {
                "plan": window["plan"],
                "expected_plan_fingerprint": pin,
                "snapshot": snapshot,
                "expected_snapshot_fingerprint": snapshot_pin,
            }
        )
        if closure is None:
            _publish(
                journal,
                pin,
                "closure",
                {
                    "closed_at_ms": closed,
                    "snapshot_fingerprint": snapshot_pin,
                },
            )
        return {
            "snapshot": snapshot,
            "snapshot_fingerprint": snapshot_pin,
            "record": record,
        }
