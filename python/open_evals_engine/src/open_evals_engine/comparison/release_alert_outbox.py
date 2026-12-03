"""Commit terminal release alerts to an operator-owned local journal."""

from __future__ import annotations

import os
import re
import stat
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from secrets import token_hex
from typing import Any

from ..artifacts import PLAN_BYTES, ArtifactError, encode_artifact, parse_artifact
from .release import (
    CALIBRATED_SOURCE_RECORD_SCHEMA,
    RECORD_SCHEMA,
    SLICED_SOURCE_RECORD_SCHEMA,
    _PIN,
    _digest,
    _exact,
    _identity,
)
from .release_alerts import (
    RELEASE_FIELDS,
    _history,
    _integer,
    _plan_verified_report,
    _policy,
    _signal_key,
    _verified_report,
)
from .release_evidence import CHECK_BYTES, SYSTEM_CHECK_BYTES

COMMIT_BYTES = CHECK_BYTES + PLAN_BYTES
SYSTEM_COMMIT_BYTES = SYSTEM_CHECK_BYTES + PLAN_BYTES
READ_BYTES = 4096
_ENTRY = "open-evals-release-alert-outbox-entry-v1"
_PAGE = "open-evals-release-alert-outbox-page-v1"
_REPORT_INDEX = "open-evals-release-alert-report-index-v1"
_FILE = re.compile(r"([0-9]{16})-([0-9a-f]{64})\.json")


def load_alert_policy(path: Path, expected: str | None = None) -> dict:
    with path.open("rb") as handle:
        policy = _policy(parse_artifact(handle.read(READ_BYTES + 1), READ_BYTES))
    if expected is not None and _digest(policy) != _identity(expected, _PIN):
        raise ArtifactError("release_alert_outbox_policy_changed")
    return policy


def _digest_release(release_id: str) -> str:
    return _digest(["open-evals-alert-outbox-release-v1", release_id])


@contextmanager
def _journal(
    root: Path, policy_pin: str, *, create: bool, exclusive: bool = False
) -> Iterator[int | None]:
    import fcntl

    options = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    directory = os.open(root, options)
    try:
        if os.fstat(directory).st_mode & 0o022:
            raise ArtifactError(
                "release_alert_outbox_requires_owner_controlled_directory"
            )
        if create:
            try:
                os.mkdir(policy_pin, mode=0o700, dir_fd=directory)
            except FileExistsError:
                pass
            os.fsync(directory)
        try:
            journal = os.open(policy_pin, options, dir_fd=directory)
        except FileNotFoundError:
            if create:
                raise
            yield None
            return
        try:
            # Use the policy directory's inode as the lock. Readers see only committed entries.
            fcntl.flock(journal, fcntl.LOCK_EX if create or exclusive else fcntl.LOCK_SH)
            yield journal
        finally:
            os.close(journal)
    finally:
        os.close(directory)


def _entries(journal: int) -> list[tuple[int, str, str]]:
    entries = []
    for name in os.listdir(journal):
        if name.endswith(".json"):
            match = _FILE.fullmatch(name)
            if match is None:
                raise ArtifactError("invalid_release_alert_outbox_filename")
            entries.append((int(match[1]), match[2], name))
    entries.sort()
    if any(sequence != i for i, (sequence, _, _) in enumerate(entries, 1)):
        raise ArtifactError("release_alert_outbox_sequence_gap")
    if len({release_pin for _, release_pin, _ in entries}) != len(entries):
        raise ArtifactError("release_alert_outbox_duplicate_release")
    return entries


def _read_artifact(journal: int, filename: str) -> Any:
    descriptor = os.open(
        filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=journal
    )
    with os.fdopen(descriptor, "rb") as handle:
        if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
            raise ArtifactError("invalid_release_alert_outbox_entry")
        return parse_artifact(handle.read(PLAN_BYTES + 1), PLAN_BYTES)


def _read(journal: int, entry: tuple[int, str, str]) -> dict:
    sequence, release_pin, filename = entry
    record = _exact(
        _read_artifact(journal, filename),
        {"schema", "sequence", "receipt", "fingerprint"},
    )
    body = {key: value for key, value in record.items() if key != "fingerprint"}
    receipt = record["receipt"]
    if (
        record["schema"] != _ENTRY
        or type(record["sequence"]) is not int
        or record["sequence"] != sequence
        or _digest(body) != record["fingerprint"]
        or not isinstance(receipt, dict)
        or _digest_release(_identity(receipt.get("release_id"))) != release_pin
    ):
        raise ArtifactError("invalid_release_alert_outbox_entry")
    return record


def _history_from_entries(
    entries: list[dict], policy: dict, policy_pin: str
) -> list[dict]:
    references = []
    for entry in entries:
        receipt = entry["receipt"]
        references.append(
            {"record": receipt, "expected_fingerprint": receipt.get("fingerprint")}
        )
    return _history(references, policy, policy_pin)


def _append(journal: int, sequence: int, release_pin: str, receipt: dict) -> dict:
    body = {"schema": _ENTRY, "sequence": sequence, "receipt": receipt}
    event = {**body, "fingerprint": _digest(body)}
    _publish_artifact(journal, f"{sequence:016d}-{release_pin}.json", event)
    return event


def _publish_artifact(journal: int, filename: str, value: dict) -> None:
    data = encode_artifact(value)
    if len(data) > PLAN_BYTES:
        raise ArtifactError("release_alert_outbox_entry_too_large")
    temp = f".pending-{token_hex(16)}"
    descriptor = os.open(
        temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=journal
    )
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.link(
            temp,
            filename,
            src_dir_fd=journal,
            dst_dir_fd=journal,
            follow_symlinks=False,
        )
        os.fsync(journal)
    finally:
        os.unlink(temp, dir_fd=journal)


def _projected_reports(
    evidence: dict, report: dict, policy: dict, policy_pin: str
) -> dict | None:
    bindings = {}
    for target, outcome in report["comparisons"].items():
        if outcome.get("kind", "engine") != "engine":
            continue
        record = evidence["comparisons"][target]["record"]
        if record.get("schema") == RECORD_SCHEMA:
            candidate = record["plan"]["candidate"]
        elif (
            record.get("schema")
            in (CALIBRATED_SOURCE_RECORD_SCHEMA, SLICED_SOURCE_RECORD_SCHEMA)
            and record["plan"]["candidate"]["kind"] == "projection"
        ):
            candidate = record["comparison"]["plan"]["candidate"]
        else:
            continue
        bindings[_digest([policy["scope"], target])] = {
            key: candidate[key] for key in ("run_id", "result_checksum")
        }
    if not bindings:
        return None
    body = {
        "schema": _REPORT_INDEX,
        "policy_fingerprint": policy_pin,
        "report_ref": {
            "plan_fingerprint": report["plan_fingerprint"],
            "report_fingerprint": report["fingerprint"],
        },
        "bindings": bindings,
    }
    return {**body, "fingerprint": _digest(body)}


def _retain_projected_reports(journal: int, index: dict | None) -> None:
    if index is None:
        return
    # Keep private source references out of the paginated alert records.
    name = "report-" + index["report_ref"]["report_fingerprint"]
    try:
        existing = _read_artifact(journal, name)
    except FileNotFoundError:
        _publish_artifact(journal, name, index)
        return
    if existing != index:
        raise ArtifactError("release_alert_report_index_conflict")
    os.fsync(journal)


def read_projected_release_report(
    *,
    root: Path,
    policy_fingerprint: str,
    plan_fingerprint: str,
    report_fingerprint: str,
    target_ref: str | None,
) -> dict | None:
    """Read the private candidate reference retained from an approved terminal release."""
    policy_pin = _identity(policy_fingerprint, _PIN)
    ref = {
        "plan_fingerprint": _identity(plan_fingerprint, _PIN),
        "report_fingerprint": _identity(report_fingerprint, _PIN),
    }
    if target_ref is None:
        return None
    _identity(target_ref, _PIN)
    with _journal(root, policy_pin, create=False) as journal:
        if journal is None:
            return None
        try:
            index = _read_artifact(journal, "report-" + report_fingerprint)
        except FileNotFoundError:
            return None
    index = _exact(
        index, {"schema", "policy_fingerprint", "report_ref", "bindings", "fingerprint"}
    )
    if (
        index["schema"] != _REPORT_INDEX
        or index["policy_fingerprint"] != policy_pin
        or index["report_ref"] != ref
        or not isinstance(index["bindings"], dict)
        or index["fingerprint"]
        != _digest({key: value for key, value in index.items() if key != "fingerprint"})
    ):
        raise ArtifactError("invalid_release_alert_report_index")
    if target_ref not in index["bindings"]:
        return None
    binding = _exact(index["bindings"][target_ref], {"run_id", "result_checksum"})
    return {
        "run_id": _identity(binding["run_id"]),
        "result_checksum": _identity(binding["result_checksum"], _PIN),
    }


def _older_routes(
    journal: int, entries: list, policy: dict, policy_pin: str, first: dict, cutoff: int
) -> dict:
    routes = {}
    newer = first
    for entry in reversed(entries):
        (older,) = _history_from_entries([_read(journal, entry)], policy, policy_pin)
        if (
            not newer["history_fingerprints"]
            or newer["history_fingerprints"][-1] != older["fingerprint"]
        ):
            raise ArtifactError("release_alert_history_gap")
        at = older["observed_at_ms"]
        if at <= cutoff:
            break
        for signal in older["signals"]:
            if signal["disposition"] == "route":
                routes.setdefault(_signal_key(signal), (at, signal))
        newer = older
    return routes


def commit_release_alerts(
    value: Any,
    *,
    root: Path,
    policy: dict,
    load_gym_runner=None,
    system_verifier=None,
    retain_projected_reports: bool = False,
) -> dict:
    """Replay terminal evidence, then atomically commit its observation and all intents."""
    request = _exact(value, RELEASE_FIELDS)
    policy = _policy(policy)
    policy_pin = _digest(policy)
    report = _verified_report(request, load_gym_runner, system_verifier)
    index = (
        _projected_reports(request["evidence"], report, policy, policy_pin)
        if retain_projected_reports
        else None
    )
    release_pin = _digest_release(request["release_id"])
    with _journal(root, policy_pin, create=True) as journal:
        assert journal is not None
        entries = _entries(journal)
        for entry in entries:
            if entry[1] == release_pin:
                saved = _read(journal, entry)
                history = _history_from_entries([saved], policy, policy_pin)
                _plan_verified_report(request, policy, history, report)
                _retain_projected_reports(journal, index)
                os.fsync(journal)
                return saved
        history = _history_from_entries(
            [_read(journal, entry) for entry in entries[-32:]], policy, policy_pin
        )
        older = {}
        if len(entries) > 32 and policy["cooldown_seconds"]:
            cutoff = request["observed_at_ms"] - 1000 * policy["cooldown_seconds"]
            if history[0]["observed_at_ms"] > cutoff:
                older = _older_routes(
                    journal, entries[:-32], policy, policy_pin, history[0], cutoff
                )
        receipt = _plan_verified_report(
            request, policy, history, report, earlier_routes=older
        )
        # Publish the candidate references before any consumer can read the alert.
        _retain_projected_reports(journal, index)
        return _append(journal, len(entries) + 1, release_pin, receipt)


def read_release_alerts(value: Any, *, root: Path, policy: dict) -> dict:
    """Read ordered committed observations following the consumer's durable cursor."""
    fields = {"after_sequence", "limit"}
    query = _exact(
        value,
        fields | {"expected_policy_fingerprint"}
        if isinstance(value, dict) and "expected_policy_fingerprint" in value
        else fields,
    )
    after = _integer(query["after_sequence"], 0, 9_999_999_999_999_999)
    limit = _integer(query["limit"], 1, 32)
    policy = _policy(policy)
    policy_pin = _digest(policy)
    if (after or "expected_policy_fingerprint" in query) and query.get(
        "expected_policy_fingerprint"
    ) != policy_pin:
        raise ArtifactError("release_alert_outbox_cursor_policy_mismatch")
    with _journal(root, policy_pin, create=False) as journal:
        entries = _entries(journal) if journal is not None else []
        if after > len(entries):
            raise ArtifactError("release_alert_outbox_cursor_ahead")
        page = [_read(journal, entry) for entry in entries[after : after + limit]]
        _history_from_entries(page, policy, policy_pin)
        if page:
            os.fsync(journal)
    return {
        "schema": _PAGE,
        "scope": policy["scope"],
        "policy_fingerprint": policy_pin,
        "observations": page,
        "next_sequence": after + len(page),
        "has_more": after + len(page) < len(entries),
    }
