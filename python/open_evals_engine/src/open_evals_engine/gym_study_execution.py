"""Dispatch judged gym studies with durable per-job claims and portable replay."""

from __future__ import annotations

import os
import sqlite3
import stat
import subprocess
from collections.abc import Callable, Iterator
from contextlib import closing, contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .artifacts import ArtifactError, parse_artifact
from .gym_episode import GymEpisodeRunner, _SHA256, encode_episode
from .gym_judgment import _SYSTEM_ARTIFACT_BYTES
from .gym_release import (
    GYM_EVIDENCE_DEPTH,
    GYM_RELEASE_BYTES,
    read_gym_comparison_request,
)
from .gym_study import (
    _CALIBRATION_FIELDS,
    _JUDGED_SCHEMAS,
    _episode_order,
    _read_retained_judgments,
    _retained_study,
    collect_gym_study,
    schedule_gym_study,
)
from .system_verifier import SYSTEM_REPLAY_TIMEOUT

_JOURNAL_ID = 0x4F454753
MAX_GYM_STUDY_JOBS = 128
_REPLAY_FIELDS = (
    "expected_plan_fingerprint",
    "retained_judgments",
    *sorted(_CALIBRATION_FIELDS),
)
JobKey = tuple[str, str, str]


@dataclass(frozen=True)
class GymStudyTransport:
    schedule: Callable[[dict], dict]
    collect: Callable[[dict], dict]
    run_episode: Callable[[dict], dict]
    list_judges: Callable[[], dict]
    run_judgment: Callable[[dict], dict]


def _encode(value: Any) -> bytes:
    return encode_episode(value, max_depth=GYM_EVIDENCE_DEPTH, sort_keys=False)


@contextmanager
def _private_file(path: Path) -> Iterator[int]:
    descriptor = os.open(
        path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600
    )
    try:
        info = os.fstat(descriptor)
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != os.getuid()
            or info.st_mode & 0o077
        ):
            raise ArtifactError("gym_study_journal_is_not_private")
        yield descriptor
    finally:
        os.close(descriptor)


@contextmanager
def _open_journal(path: Path, plan_pin: str) -> Iterator[sqlite3.Connection]:
    import fcntl

    parent = path.parent.stat()
    if (
        not stat.S_ISDIR(parent.st_mode)
        or parent.st_uid != os.getuid()
        or parent.st_mode & 0o077
    ):
        raise ArtifactError("gym_study_journal_requires_private_directory")
    with _private_file(path.with_name(path.name + ".lock")) as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise ArtifactError("gym_study_journal_busy") from exc
        try:
            with (
                _private_file(path) as descriptor,
                closing(sqlite3.connect(path, timeout=0)) as database,
            ):
                database.execute("PRAGMA synchronous=FULL")
                if os.fstat(descriptor).st_size == 0:
                    with database:
                        database.execute("BEGIN IMMEDIATE")
                        database.execute(f"PRAGMA application_id={_JOURNAL_ID}")
                        database.execute("CREATE TABLE study (plan_pin TEXT NOT NULL)")
                        database.execute(
                            "CREATE TABLE jobs (phase TEXT, arm TEXT, row_id TEXT, receipt BLOB, "
                            "PRIMARY KEY (phase, arm, row_id))"
                        )
                        database.execute("INSERT INTO study VALUES (?)", (plan_pin,))
                    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
                    try:
                        os.fsync(directory)
                    finally:
                        os.close(directory)
                if database.execute("PRAGMA application_id").fetchone() != (
                    _JOURNAL_ID,
                ):
                    raise ArtifactError("invalid_gym_study_journal")
                if database.execute("SELECT plan_pin FROM study").fetchall() != [
                    (plan_pin,)
                ]:
                    raise ArtifactError("gym_study_journal_plan_pin_mismatch")
                yield database
        except sqlite3.Error as exc:
            raise ArtifactError("gym_study_journal_io_failed") from exc


def _receipt_pin(value: Any) -> str:
    pin = value.get("fingerprint") if isinstance(value, dict) else None
    if not isinstance(pin, str) or not _SHA256.fullmatch(pin):
        raise ArtifactError("invalid_gym_study_job_receipt")
    return pin


def _system_command(
    verifier: Path, registry: Path, request: dict | None = None
) -> dict:
    list_bindings = request is None
    command = ["list", "--gym-judges"] if list_bindings else ["run", "-"]
    try:
        result = subprocess.run(
            [str(verifier), "system", *command, "--registry", str(registry)],
            input=b"" if list_bindings else _encode(request),
            capture_output=True,
            timeout=SYSTEM_REPLAY_TIMEOUT,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise ArtifactError("gym_study_system_command_timeout") from exc
    if result.returncode not in ((0,) if list_bindings else (0, 3)):
        raise ArtifactError(
            "gym_study_system_registry_invalid"
            if list_bindings
            else "gym_study_judgment_dispatch_failed"
        )
    value = parse_artifact(result.stdout, _SYSTEM_ARTIFACT_BYTES)
    if not isinstance(value, dict):
        raise ArtifactError("invalid_gym_study_system_response")
    return value


def local_gym_study_transport(
    runner: GymEpisodeRunner, *, system_verifier: Path, system_registry: Path
) -> GymStudyTransport:
    return GymStudyTransport(
        schedule=lambda value: schedule_gym_study(
            value, runner, system_verifier=system_verifier, preflight_agents=True
        ),
        collect=lambda value: collect_gym_study(
            value, runner, system_verifier=system_verifier
        ),
        run_episode=runner.run_agent,
        list_judges=lambda: _system_command(system_verifier, system_registry),
        run_judgment=lambda value: _system_command(
            system_verifier, system_registry, value
        ),
    )


def _restore_jobs(
    database: sqlite3.Connection,
    request: dict,
    episode_ids: dict[tuple[str, str], str],
    supplied: dict[JobKey, dict],
) -> tuple[dict[JobKey, dict], JobKey | None]:
    count, size = database.execute(
        "SELECT COUNT(*), TOTAL(LENGTH(receipt)) FROM jobs"
    ).fetchone()
    if count > MAX_GYM_STUDY_JOBS or size > GYM_RELEASE_BYTES:
        raise ArtifactError("gym_study_journal_exceeds_replay_limit")
    imports = dict(supplied)
    outstanding = None
    for phase, arm, row, raw in database.execute(
        "SELECT phase, arm, row_id, receipt FROM jobs"
    ):
        key = phase, arm, row
        if phase not in ("episode", "judgment") or (arm, row) not in episode_ids:
            raise ArtifactError("invalid_gym_study_journal_job")
        if raw is None:
            if outstanding is not None:
                raise ArtifactError("invalid_gym_study_journal_claims")
            outstanding = key
            continue
        if not isinstance(raw, bytes):
            raise ArtifactError("invalid_gym_study_journal_receipt")
        receipt = parse_artifact(raw, GYM_RELEASE_BYTES)
        if phase == "episode":
            record = receipt.get("record") if isinstance(receipt, dict) else None
            plan = record.get("plan") if isinstance(record, dict) else None
            valid = (
                isinstance(plan, dict)
                and plan.get("episode_id") == episode_ids[arm, row]
            )
        else:
            valid = isinstance(receipt, dict) and (
                receipt.get("arm"),
                receipt.get("row_id"),
            ) == (arm, row)
        if not valid:
            raise ArtifactError("invalid_gym_study_journal_receipt")
        if key in imports:
            supplied_receipt = imports.pop(key)
            if sorted(supplied_receipt) != sorted(receipt) or any(
                _encode(supplied_receipt[field]) != _encode(receipt[field])
                for field in supplied_receipt
            ):
                raise ArtifactError("gym_study_job_receipt_conflict")
        request["retained" if phase == "episode" else "retained_judgments"].append(
            receipt
        )
    return imports, outstanding


def _pending(request: dict) -> dict:
    return {
        "status": "pending",
        "plan_fingerprint": request["expected_plan_fingerprint"],
        "completed_episodes": len(request["retained"]),
        "completed_judgments": len(request["retained_judgments"]),
    }


def execute_judged_gym_study(
    value: Any,
    transport: GymStudyTransport,
    *,
    journal: Path,
    max_jobs: int = MAX_GYM_STUDY_JOBS,
) -> dict:
    """Advance an approved study and return its original evidence for offline replay."""
    if type(max_jobs) is not int or not 1 <= max_jobs <= MAX_GYM_STUDY_JOBS:
        raise ArtifactError("invalid_gym_study_job_limit")
    request = read_gym_comparison_request(value)
    plan, pin, episodes, retained = _retained_study(request)
    if plan["schema"] not in _JUDGED_SCHEMAS:
        raise ArtifactError("gym_study_execute_requires_judged_plan")
    episode_ids = {
        (arm, row["row_id"]): row["episode_id"] for arm, row in _episode_order(episodes)
    }
    supplied = {
        ("episode", arm, row): {
            "record": retained[identity],
            "expected_fingerprint": retained[identity]["fingerprint"],
        }
        for (arm, row), identity in episode_ids.items()
        if identity in retained
    }
    supplied.update(
        {
            ("judgment", arm, row): receipt
            for (arm, row), receipt in _read_retained_judgments(
                request.get("retained_judgments", []), plan
            ).items()
        }
    )
    # The scheduler accepts original receipts from the operator and the journal.
    request = {**request, "retained": [], "retained_judgments": []}
    with _open_journal(journal, pin) as database:
        imports, outstanding = _restore_jobs(database, request, episode_ids, supplied)
        for (phase, _, _), receipt in imports.items():
            request["retained" if phase == "episode" else "retained_judgments"].append(
                receipt
            )
        schedule = transport.schedule(request)
        if outstanding is not None and outstanding not in imports:
            phase, arm, row = outstanding
            return {
                **_pending(request),
                "status": "needs_reconciliation",
                "phase": phase,
                "arm": arm,
                "row_id": row,
            }
        with database:
            database.executemany(
                "INSERT OR REPLACE INTO jobs VALUES (?, ?, ?, ?)",
                ((*key, _encode(receipt)) for key, receipt in imports.items()),
            )

        request_bytes = len(_encode(request))

        def claim(key: JobKey) -> None:
            with database:
                database.execute("INSERT INTO jobs VALUES (?, ?, ?, NULL)", key)

        def complete(key: JobKey, receipt: dict) -> None:
            nonlocal request_bytes
            raw = _encode(receipt)
            with database:
                database.execute(
                    "UPDATE jobs SET receipt=? WHERE phase=? AND arm=? AND row_id=? AND receipt IS NULL",
                    (raw, *key),
                )
            field = "retained" if key[0] == "episode" else "retained_judgments"
            request_bytes += len(raw) + bool(request[field])
            if request_bytes > GYM_RELEASE_BYTES:
                raise ArtifactError("gym_study_journal_exceeds_replay_limit")
            request[field].append(receipt)

        if schedule["pending"] or schedule["judge_cases"]:
            systems = transport.list_judges().get("systems")
            matches = (
                [
                    item["systemId"]
                    for item in systems
                    if isinstance(item, dict)
                    and isinstance(item.get("systemId"), str)
                    and item.get("bindingFingerprint")
                    == schedule["binding_fingerprint"]
                ]
                if isinstance(systems, list)
                else []
            )
            if len(matches) != 1:
                raise ArtifactError("gym_study_judge_binding_not_registered")
            system_id = matches[0]

        pending = schedule["pending"]
        for job in pending[:max_jobs]:
            episode = job["plan"]
            key = "episode", job["arm"], episode["row_id"]
            claim(key)
            record = transport.run_episode(episode)
            complete(
                key, {"record": record, "expected_fingerprint": _receipt_pin(record)}
            )
        if len(pending) > max_jobs:
            return _pending(request)
        max_jobs -= len(pending)
        if pending:
            schedule = transport.schedule(request)

        judge_jobs = schedule["judge_cases"]
        for job in judge_jobs[:max_jobs]:
            arm, row = job["arm"], job["row_id"]
            key = "judgment", arm, row
            claim(key)
            artifact = transport.run_judgment(
                {
                    **job["projection"]["case"],
                    "systemId": system_id,
                    "bindingFingerprint": schedule["binding_fingerprint"],
                },
            )
            complete(
                key,
                {
                    "arm": arm,
                    "row_id": row,
                    "artifact": artifact,
                    "expected_fingerprint": _receipt_pin(artifact),
                },
            )
        if len(judge_jobs) > max_jobs:
            return _pending(request)

        judgments = {
            (item["arm"], item["row_id"]): item
            for item in request["retained_judgments"]
        }
        request["retained_judgments"] = [
            judgments[key] for key in episode_ids if key in judgments
        ]
        record = transport.collect(request)
        # Graph archives retain their original order. The study record uses canonical order.
        record = parse_artifact(
            encode_episode(record, max_depth=GYM_EVIDENCE_DEPTH), GYM_RELEASE_BYTES
        )
        return {
            **{key: request[key] for key in _REPLAY_FIELDS if key in request},
            "record": record,
        }
