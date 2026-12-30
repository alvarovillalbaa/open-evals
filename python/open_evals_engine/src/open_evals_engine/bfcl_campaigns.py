"""Durably dispatch BFCL cases and replay the normalized scoring evidence."""

from __future__ import annotations

import os
import sqlite3
import stat
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from open_evals_engine.artifacts import (
    PLAN_BYTES,
    RECORD_BYTES,
    ArtifactError,
    _bounded_number,
    _fields,
    _fingerprint,
    _identifier,
    encode_artifact,
    execute_plan,
    parse_artifact,
    validate_json,
)
from open_evals_engine.bfcl import BFCL_BIND_BYTES, _pin, bfcl_matrix
from open_evals_engine.bfcl_provider import (
    _MATRIX_FIELDS,
    _PLAN_FIELDS,
    archived_response_bytes,
    bind_provider_observations,
    decode_provider_observation,
    plan_bfcl_provider,
)
from open_evals_engine.bfcl_transport import Transport

BFCL_CAMPAIGN_VERIFY_BYTES = BFCL_BIND_BYTES + 2 * RECORD_BYTES
_CAMPAIGN_FIELDS = (
    _PLAN_FIELDS
    | _MATRIX_FIELDS
    | {
        "generation",
        "expected_plan_fingerprint",
        "transport",
    }
)
_RECONCILE_FIELDS = {
    "row_id",
    "request_fingerprint",
    "request_body_sha256",
    "response_sha256",
    "response_json",
}
_DATABASE_ID = 0x4246434C
TransportFactory = Callable[[str, str], Transport]


def _campaign(value: Any) -> tuple[dict, dict, str]:
    request = _fields(value, _CAMPAIGN_FIELDS, _CAMPAIGN_FIELDS)
    wire_fields = _PLAN_FIELDS | {"generation"}
    plan = plan_bfcl_provider({key: request[key] for key in wire_fields})
    if plan["fingerprint"] != _pin(request["expected_plan_fingerprint"]):
        raise ArtifactError("bfcl_provider_plan_pin_mismatch")
    identity = {
        "schema": "open-evals-bfcl-campaign-v1",
        "provider_plan_fingerprint": plan["fingerprint"],
        "transport": _identifier(request["transport"]),
        "dataset": _identifier(request["dataset"]),
        "eval_set": _identifier(request["eval_set"]),
        "threshold": _bounded_number(request["threshold"], 0, 100),
    }
    return request, plan, _fingerprint(identity)


@contextmanager
def _journal(path: Path, fingerprint: str) -> Iterator[sqlite3.Connection]:
    import fcntl

    options = os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW
    lock_path = path.with_name(path.name + ".lock")
    descriptor = os.open(lock_path, options, 0o600)
    try:
        if not stat.S_ISREG(os.fstat(descriptor).st_mode):
            raise ArtifactError("invalid_bfcl_campaign_journal")
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise ArtifactError("bfcl_campaign_journal_busy") from exc
        journal_descriptor = os.open(path, options, 0o600)
        try:
            info = os.fstat(journal_descriptor)
            if not stat.S_ISREG(info.st_mode):
                raise ArtifactError("invalid_bfcl_campaign_journal")
            empty = info.st_size == 0
        finally:
            os.close(journal_descriptor)
        database = sqlite3.connect(path, timeout=0)
        try:
            database.execute("PRAGMA synchronous=FULL")
            if empty:
                with database:
                    database.execute("BEGIN IMMEDIATE")
                    database.execute(f"PRAGMA application_id={_DATABASE_ID}")
                    database.execute("CREATE TABLE campaign(fingerprint TEXT NOT NULL)")
                    database.execute(
                        "CREATE TABLE dispatch(row_id TEXT PRIMARY KEY, observation BLOB)"
                    )
                    database.execute("INSERT INTO campaign VALUES (?)", (fingerprint,))
            if database.execute("PRAGMA application_id").fetchone() != (_DATABASE_ID,):
                raise ArtifactError("invalid_bfcl_campaign_journal")
            if database.execute("SELECT fingerprint FROM campaign").fetchall() != [
                (fingerprint,)
            ]:
                raise ArtifactError("bfcl_campaign_journal_pin_mismatch")
            yield database
        finally:
            database.close()
    except sqlite3.Error as exc:
        raise ArtifactError("bfcl_campaign_journal_io_failed") from exc
    finally:
        os.close(descriptor)


def _resume(database: sqlite3.Connection, plan: dict) -> tuple[list, str | None]:
    attempts = database.execute(
        "SELECT row_id, observation FROM dispatch ORDER BY rowid"
    )
    observations = []
    outstanding = None
    for index, (row_id, raw) in enumerate(attempts):
        if (
            outstanding is not None
            or index >= len(plan["rows"])
            or row_id != plan["rows"][index]["row_id"]
        ):
            raise ArtifactError("invalid_bfcl_campaign_dispatch_order")
        if raw is None:
            outstanding = row_id
        else:
            if not isinstance(raw, bytes):
                raise ArtifactError("invalid_bfcl_campaign_observation")
            observation = parse_artifact(raw, PLAN_BYTES)
            if not isinstance(observation, dict) or observation.get("row_id") != row_id:
                raise ArtifactError("invalid_bfcl_campaign_observation")
            observations.append(observation)
    return observations, outstanding


def _observe(database: sqlite3.Connection, observations: list, item: dict) -> None:
    if any(prior.get("response_id") == item["response_id"] for prior in observations):
        raise ArtifactError("duplicate_bfcl_provider_response")
    raw = encode_artifact(item)
    with database:
        updated = database.execute(
            "UPDATE dispatch SET observation=? WHERE row_id=? AND observation IS NULL",
            (raw, item["row_id"]),
        )
        if updated.rowcount != 1:
            raise ArtifactError("bfcl_campaign_observation_without_claim")
    observations.append(item)


def _score(request: dict, plan: dict, fingerprint: str, observations: list) -> dict:
    binding = bind_provider_observations(request, plan, observations)
    body = {
        "schema": "open-evals-bfcl-campaign-run-v1",
        "campaign_fingerprint": fingerprint,
        "binding_fingerprint": binding["fingerprint"],
        "observations": observations,
        "run": execute_plan(binding["matrix"]),
    }
    return {**body, "fingerprint": _fingerprint(body)}


def _progress(
    request: dict,
    plan: dict,
    fingerprint: str,
    observations: list,
    outstanding: str | None = None,
    error: str | None = None,
) -> dict:
    status = "reconciliation_required" if outstanding is not None else "pending"
    result = {
        "status": status,
        "campaign_fingerprint": fingerprint,
        "observed_rows": len(observations),
        "total_rows": len(plan["rows"]),
    }
    if outstanding is not None:
        result["outstanding_row_id"] = outstanding
    if error:
        result["last_error"] = error
    if len(observations) == len(plan["rows"]):
        result["status"] = "completed"
        result["record"] = _score(request, plan, fingerprint, observations)
    return result


def run_bfcl_campaign(
    value: Any,
    journal: Path,
    max_rows: int,
    connect: TransportFactory,
) -> dict:
    if type(max_rows) is not int or not 1 <= max_rows <= 128:
        raise ArtifactError("invalid_bfcl_campaign_dispatch_limit")
    request, plan, fingerprint = _campaign(value)
    with _journal(journal, fingerprint) as database:
        observations, outstanding = _resume(database, plan)
        rows = plan["rows"][len(observations) : len(observations) + max_rows]
        if outstanding is not None or not rows:
            return _progress(request, plan, fingerprint, observations, outstanding)
        # Validate grading settings and the empty matrix before committing any sends.
        bfcl_matrix(
            {
                **{key: request[key] for key in _MATRIX_FIELDS},
                "outputs": [
                    {"row_id": row["row_id"], "output": []} for row in plan["rows"]
                ],
            }
        )
        send = connect(request["transport"], plan["profile"])
        for row in rows:
            row_id = row["row_id"]
            with database:
                database.execute("INSERT INTO dispatch VALUES (?, NULL)", (row_id,))
            try:
                sent_hash, raw = send(
                    {**row["request"], "headers": dict(row["request"]["headers"])}
                )
            except Exception:
                return _progress(
                    request,
                    plan,
                    fingerprint,
                    observations,
                    row_id,
                    "bfcl_campaign_transport_failed",
                )
            try:
                if not isinstance(raw, bytes):
                    raise ArtifactError("invalid_bfcl_transport_response")
                if sent_hash != row["request"]["body_sha256"]:
                    raise ArtifactError("bfcl_provider_request_body_pin_mismatch")
                item = decode_provider_observation(plan, row, raw)
                _observe(database, observations, item)
            except ArtifactError as exc:
                return _progress(
                    request, plan, fingerprint, observations, row_id, str(exc)
                )
        return _progress(request, plan, fingerprint, observations)


def reconcile_bfcl_campaign(value: Any, journal: Path) -> dict:
    fields = {"campaign", "receipt"}
    payload = _fields(value, fields, fields)
    request, plan, fingerprint = _campaign(payload["campaign"])
    receipt = _fields(payload["receipt"], _RECONCILE_FIELDS, _RECONCILE_FIELDS)
    with _journal(journal, fingerprint) as database:
        observations, outstanding = _resume(database, plan)
        if outstanding is None or receipt["row_id"] != outstanding:
            raise ArtifactError("bfcl_campaign_receipt_without_outstanding_row")
        row = plan["rows"][len(observations)]
        if receipt["request_fingerprint"] != row["request_fingerprint"]:
            raise ArtifactError("bfcl_provider_request_pin_mismatch")
        if receipt["request_body_sha256"] != row["request"]["body_sha256"]:
            raise ArtifactError("bfcl_provider_request_body_pin_mismatch")
        raw = archived_response_bytes(
            receipt["response_json"], receipt["response_sha256"]
        )
        item = decode_provider_observation(plan, row, raw)
        _observe(database, observations, item)
        return _progress(request, plan, fingerprint, observations)


def verify_bfcl_campaign(value: Any) -> dict:
    fields = {"campaign", "record", "expected_record_fingerprint"}
    payload = _fields(value, fields, fields)
    request, plan, fingerprint = _campaign(payload["campaign"])
    record = payload["record"]
    if (
        not isinstance(record, dict)
        or record.get("campaign_fingerprint") != fingerprint
    ):
        raise ArtifactError("bfcl_campaign_replay_mismatch")
    try:
        validate_json(record)
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc
    derived = _score(request, plan, fingerprint, record.get("observations"))
    expected = _pin(payload["expected_record_fingerprint"])
    if expected != derived["fingerprint"] or encode_artifact(
        derived
    ) != encode_artifact(record):
        raise ArtifactError("bfcl_campaign_replay_mismatch")
    return {"verified": True, "fingerprint": expected}
