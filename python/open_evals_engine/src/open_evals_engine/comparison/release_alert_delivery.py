"""Hand committed release alerts to an operator's idempotent notification service."""

from __future__ import annotations

import os
import stat
from collections.abc import Callable, Mapping
from copy import deepcopy
from pathlib import Path
from secrets import token_hex

from ..artifacts import ArtifactError, encode_artifact, parse_artifact
from .release import _PIN, _digest, _exact, _identity
from .release_alert_outbox import _journal, read_release_alerts
from .release_alerts import _integer, _policy

_STATE = "open-evals-release-alert-delivery-state-v1"
_INTENT = "open-evals-release-alert-delivery-intent-v1"
_CHECKPOINT = "checkpoint.json"
_CHECKPOINT_BYTES = 4096
Receiver = Callable[[dict], dict]


def _read_checkpoint(directory: int, policy_pin: str, receiver_id: str) -> dict:
    initial = {
        "schema": _STATE,
        "policy_fingerprint": policy_pin,
        "receiver_id": receiver_id,
        "sequence": 0,
        "last_entry": None,
        "pending_entry": None,
        "confirmed": 0,
    }
    try:
        descriptor = os.open(
            _CHECKPOINT, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory
        )
    except FileNotFoundError:
        return initial
    with os.fdopen(descriptor, "rb") as handle:
        if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
            raise ArtifactError("invalid_release_alert_delivery_checkpoint")
        envelope = parse_artifact(handle.read(_CHECKPOINT_BYTES + 1), _CHECKPOINT_BYTES)
    envelope = _exact(envelope, {"checkpoint", "fingerprint"})
    checkpoint = _exact(envelope["checkpoint"], set(initial))
    if (
        checkpoint["schema"] != _STATE
        or checkpoint["policy_fingerprint"] != policy_pin
        or checkpoint["receiver_id"] != receiver_id
        or _digest(checkpoint) != envelope["fingerprint"]
    ):
        raise ArtifactError("release_alert_delivery_checkpoint_mismatch")
    sequence = _integer(checkpoint["sequence"], 0, 9_999_999_999_999_999)
    confirmed = _integer(checkpoint["confirmed"], 0, 128)
    if sequence:
        _identity(checkpoint["last_entry"], _PIN)
    elif checkpoint["last_entry"] is not None:
        raise ArtifactError("invalid_release_alert_delivery_checkpoint")
    if checkpoint["pending_entry"] is not None:
        _identity(checkpoint["pending_entry"], _PIN)
    elif confirmed:
        raise ArtifactError("invalid_release_alert_delivery_checkpoint")
    return checkpoint


def _save_checkpoint(directory: int, checkpoint: dict) -> None:
    data = encode_artifact(
        {"checkpoint": checkpoint, "fingerprint": _digest(checkpoint)}
    )
    name = f".pending-{token_hex(16)}"
    descriptor = os.open(
        name, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=directory
    )
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.rename(name, _CHECKPOINT, src_dir_fd=directory, dst_dir_fd=directory)
    finally:
        try:
            os.unlink(name, dir_fd=directory)
        except FileNotFoundError:
            pass
    os.fsync(directory)


def _intent(observation: dict, signal: dict) -> dict:
    receipt = observation["receipt"]
    return {
        "schema": _INTENT,
        **{
            key: receipt[key]
            for key in ("scope", "policy_fingerprint", "report_ref", "observed_at_ms")
        },
        **{
            key: signal[key]
            for key in (
                "idempotency_key",
                "route",
                "trigger",
                "target_ref",
                "severity",
                "consecutive_observations",
                "metrics",
            )
        },
    }


def _accept(receiver: Receiver, intent: dict) -> None:
    expected = {
        "idempotency_key": intent["idempotency_key"],
        "payload_fingerprint": _digest(intent),
    }
    try:
        receipt = receiver(deepcopy(intent))
    except Exception:
        raise ArtifactError("release_alert_receiver_unconfirmed") from None
    if not isinstance(receipt, dict) or receipt != expected:
        raise ArtifactError("release_alert_receiver_receipt_mismatch")


def deliver_release_alerts(
    *,
    root: Path,
    state_root: Path,
    policy: dict,
    expected_policy_fingerprint: str,
    receiver_id: str,
    routes: Mapping[str, Receiver],
    limit: int = 32,
) -> dict:
    """Offer one page to trusted receivers and checkpoint confirmed acceptances.

    A receiver must durably accept by idempotency key, return the same receipt
    on replay, and reject a conflicting payload for an existing key.
    """
    policy = _policy(policy)
    policy_pin = _identity(expected_policy_fingerprint, _PIN)
    if _digest(policy) != policy_pin:
        raise ArtifactError("release_alert_outbox_policy_changed")
    receiver_id = _identity(receiver_id)
    _integer(limit, 1, 32)
    expected_routes = set(policy["routes"].values())
    if (
        not isinstance(routes, Mapping)
        or set(routes) != expected_routes
        or any(not callable(receiver) for receiver in routes.values())
    ):
        raise ArtifactError("release_alert_receiver_routes_mismatch")
    receivers = dict(routes)
    if root.samefile(state_root):
        raise ArtifactError("release_alert_delivery_requires_separate_state")

    def read(after: int, count: int) -> dict:
        return read_release_alerts(
            {
                "after_sequence": after,
                "limit": count,
                "expected_policy_fingerprint": policy_pin,
            },
            root=root,
            policy=policy,
        )

    with _journal(state_root, policy_pin, create=True) as directory:
        assert directory is not None
        checkpoint = _read_checkpoint(directory, policy_pin, receiver_id)
        os.fsync(directory)
        start = checkpoint["sequence"]
        if start:
            anchor = read(start - 1, 1)["observations"]
            if not anchor or anchor[0]["fingerprint"] != checkpoint["last_entry"]:
                raise ArtifactError("release_alert_delivery_outbox_changed")
        page = read(start, limit)
        if checkpoint["pending_entry"] and (
            not page["observations"]
            or page["observations"][0]["fingerprint"] != checkpoint["pending_entry"]
        ):
            raise ArtifactError("release_alert_delivery_outbox_changed")
        newly_confirmed = 0
        for observation in page["observations"]:
            signals = [
                item
                for item in observation["receipt"]["signals"]
                if item["disposition"] == "route"
            ]
            confirmed = checkpoint["confirmed"]
            if confirmed > len(signals):
                raise ArtifactError("invalid_release_alert_delivery_checkpoint")
            if signals and checkpoint["pending_entry"] is None:
                # Persist the immutable observation before its first receiver call.
                checkpoint["pending_entry"] = observation["fingerprint"]
                _save_checkpoint(directory, checkpoint)
            for index, signal in enumerate(signals[confirmed:], confirmed + 1):
                _accept(receivers[signal["route"]], _intent(observation, signal))
                checkpoint["confirmed"] = index
                _save_checkpoint(directory, checkpoint)
                newly_confirmed += 1
            checkpoint.update(
                sequence=observation["sequence"],
                last_entry=observation["fingerprint"],
                pending_entry=None,
                confirmed=0,
            )
            _save_checkpoint(directory, checkpoint)
        return {
            "schema": "open-evals-release-alert-delivery-page-v1",
            "policy_fingerprint": policy_pin,
            "receiver_id": receiver_id,
            "next_sequence": checkpoint["sequence"],
            "newly_confirmed": newly_confirmed,
            "has_more": page["has_more"],
        }
