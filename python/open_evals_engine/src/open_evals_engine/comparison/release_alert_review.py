"""Record operator acknowledgment of an exact committed release alert."""

from __future__ import annotations

import os
import re
from pathlib import Path
from time import time_ns

from ..artifacts import ArtifactError
from .release import _PIN, _digest, _exact, _identity
from .release_alert_outbox import (
    _entries,
    _history_from_entries,
    _journal,
    _publish_artifact,
    _read,
    _read_artifact,
    read_release_alerts,
)
from .release_alerts import _integer, _policy

_ACK = "open-evals-release-alert-acknowledgment-v1"
_PAGE = "open-evals-release-alert-review-page-v1"
_KEY = re.compile(r"eval-alert:[0-9a-f]{64}")


def _binding(entry: dict, key: str) -> dict:
    return {
        "schema": _ACK,
        "policy_fingerprint": entry["receipt"]["policy_fingerprint"],
        "sequence": entry["sequence"],
        "entry_fingerprint": entry["fingerprint"],
        "idempotency_key": key,
    }


def _ack_name(key: str) -> str:
    return "ack-" + key.removeprefix("eval-alert:")


def _read_ack(journal: int, binding: dict) -> dict | None:
    try:
        value = _read_artifact(journal, _ack_name(binding["idempotency_key"]))
    except FileNotFoundError:
        return None
    value = _exact(
        value, set(binding) | {"operator_id", "acknowledged_at_ms", "fingerprint"}
    )
    body = {key: field for key, field in value.items() if key != "fingerprint"}
    if (
        any(binding[key] != value[key] for key in binding)
        or type(value["sequence"]) is not int
        or _digest(body) != value["fingerprint"]
    ):
        raise ArtifactError("invalid_release_alert_acknowledgment")
    _identity(value["operator_id"])
    _integer(value["acknowledged_at_ms"], 0, 253_402_300_799_999)
    return value


def acknowledge_release_alert(
    value: dict, *, root: Path, policy: dict, operator_id: str
) -> dict:
    """Record the first acknowledgment of a routed signal under the policy lock."""
    fields = {
        "sequence",
        "expected_entry_fingerprint",
        "expected_policy_fingerprint",
        "idempotency_key",
    }
    if isinstance(value, dict) and "expected_operator_id" in value:
        fields.add("expected_operator_id")
    request = _exact(value, fields)
    policy = _policy(policy)
    policy_pin = _digest(policy)
    if request["expected_policy_fingerprint"] != policy_pin:
        raise ArtifactError("release_alert_acknowledgment_policy_mismatch")
    operator_id = _identity(operator_id)
    if (
        "expected_operator_id" in request
        and _identity(request["expected_operator_id"]) != operator_id
    ):
        raise ArtifactError("release_alert_acknowledgment_operator_mismatch")
    sequence = _integer(request["sequence"], 1, 9_999_999_999_999_999)
    entry_pin = _identity(request["expected_entry_fingerprint"], _PIN)
    key = _identity(request["idempotency_key"], _KEY)
    with _journal(root, policy_pin, create=False, exclusive=True) as journal:
        entries = _entries(journal) if journal is not None else []
        if journal is None or sequence > len(entries):
            raise ArtifactError("release_alert_acknowledgment_entry_missing")
        entry = _read(journal, entries[sequence - 1])
        if entry["fingerprint"] != entry_pin:
            raise ArtifactError("release_alert_acknowledgment_entry_mismatch")
        (receipt,) = _history_from_entries([entry], policy, policy_pin)
        if not any(
            signal["idempotency_key"] == key and signal["disposition"] == "route"
            for signal in receipt["signals"]
        ):
            raise ArtifactError("release_alert_acknowledgment_signal_not_routed")
        binding = _binding(entry, key)
        saved = _read_ack(journal, binding)
        if saved is not None:
            os.fsync(journal)
            return saved
        body = {
            **binding,
            "operator_id": operator_id,
            "acknowledged_at_ms": time_ns() // 1_000_000,
        }
        acknowledgment = {**body, "fingerprint": _digest(body)}
        _publish_artifact(journal, _ack_name(key), acknowledgment)
        return acknowledgment


def review_release_alerts(value: dict, *, root: Path, policy: dict) -> dict:
    """List routed aggregate signals alongside their first acknowledgment, if any."""
    page = read_release_alerts(value, root=root, policy=policy)
    alerts = []
    if page["observations"]:
        with _journal(root, page["policy_fingerprint"], create=False) as journal:
            if journal is None:
                raise ArtifactError("release_alert_review_outbox_missing")
            for entry in page["observations"]:
                receipt = entry["receipt"]
                for signal in receipt["signals"]:
                    if signal["disposition"] != "route":
                        continue
                    alerts.append(
                        {
                            "sequence": entry["sequence"],
                            "entry_fingerprint": entry["fingerprint"],
                            "release_id": receipt["release_id"],
                            "observed_at_ms": receipt["observed_at_ms"],
                            "report_ref": receipt["report_ref"],
                            "signal": signal,
                            "acknowledgment": _read_ack(
                                journal, _binding(entry, signal["idempotency_key"])
                            ),
                        }
                    )
            os.fsync(journal)
    return {
        "schema": _PAGE,
        "scope": page["scope"],
        "policy_fingerprint": page["policy_fingerprint"],
        "alerts": alerts,
        "next_sequence": page["next_sequence"],
        "has_more": page["has_more"],
    }
