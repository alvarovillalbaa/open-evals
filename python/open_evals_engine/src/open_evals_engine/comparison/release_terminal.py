"""Preserve the exact evidence and verdict selected by a release coordinator."""

from __future__ import annotations

from hashlib import sha256
from pathlib import Path

from ..artifacts import RECORD_BYTES, ArtifactError
from ..gym_episode import encode_episode
from .release import _PIN, _digest, _exact, _identity
from .release_alert_outbox import commit_release_alerts
from .release_alerts import _integer, _policy
from .release_evidence import CHECK_BYTES, SYSTEM_CHECK_BYTES, check_release_evidence
from .suite_window import verify_suite_window_observation_identity
from .system_replay import SYSTEM_RELEASE_DEPTH

SCHEMA = "open-evals-terminal-release-v1"
TERMINAL_BYTES = CHECK_BYTES + RECORD_BYTES
SYSTEM_TERMINAL_BYTES = SYSTEM_CHECK_BYTES + RECORD_BYTES
COMMIT_ENVELOPE_BYTES = 256
_FIELDS = {"release_id", "observed_at_ms", "policy_fingerprint", "evidence"}


def encode_terminal_release(value: dict, *, sort_keys: bool = True) -> bytes:
    """Preserve source numeric types, including the gym episode wire."""
    return encode_episode(
        value, max_depth=SYSTEM_RELEASE_DEPTH + 2, sort_keys=sort_keys
    )


def _fingerprint(body: dict, system_verifier: Path | None) -> str:
    encoded = encode_terminal_release(body)
    limit = SYSTEM_TERMINAL_BYTES if system_verifier else TERMINAL_BYTES
    if len(encoded) + 128 > limit:
        raise ArtifactError("terminal_release_archive_too_large")
    return sha256(encoded).hexdigest()


def seal_terminal_release(
    value: dict, *, load_gym_runner=None, system_verifier=None
) -> dict:
    """Replay a release verdict and bind it to its identity, time, and alert policy."""
    request = _exact(value, _FIELDS)
    _identity(request["release_id"])
    _integer(request["observed_at_ms"], 0, 253_402_300_799_999)
    _identity(request["policy_fingerprint"], _PIN)
    report = check_release_evidence(
        request["evidence"],
        load_gym_runner=load_gym_runner,
        system_verifier=system_verifier,
    )
    verify_suite_window_observation_identity(request, report)
    body = {"schema": SCHEMA, **request, "report": report}
    return {**body, "fingerprint": _fingerprint(body, system_verifier)}


def commit_terminal_release(
    value: dict,
    *,
    expected_fingerprint: str | None = None,
    root: Path,
    policy: dict,
    load_gym_runner=None,
    system_verifier=None,
) -> dict:
    """Replay an approved archive, then commit its observation to the bound policy."""
    if expected_fingerprint is None:
        request = _exact(value, {"archive", "expected_fingerprint"})
        value, expected_fingerprint = (
            request["archive"],
            request["expected_fingerprint"],
        )
    archive = _exact(value, _FIELDS | {"schema", "report", "fingerprint"})
    pin = _identity(expected_fingerprint, _PIN)
    body = {key: value for key, value in archive.items() if key != "fingerprint"}
    if (
        archive["schema"] != SCHEMA
        or archive["fingerprint"] != pin
        or _fingerprint(body, system_verifier) != pin
    ):
        raise ArtifactError("terminal_release_archive_pin_mismatch")
    policy = _policy(policy)
    if _digest(policy) != archive["policy_fingerprint"]:
        raise ArtifactError("terminal_release_policy_mismatch")
    report = archive["report"]
    if not isinstance(report, dict) or report.get("fingerprint") != _digest(
        {key: value for key, value in report.items() if key != "fingerprint"}
    ):
        raise ArtifactError("terminal_release_report_pin_mismatch")
    entry = commit_release_alerts(
        {
            "release_id": archive["release_id"],
            "observed_at_ms": archive["observed_at_ms"],
            "expected_report_fingerprint": report["fingerprint"],
            "evidence": archive["evidence"],
        },
        root=root,
        policy=policy,
        load_gym_runner=load_gym_runner,
        system_verifier=system_verifier,
        retain_projected_reports=True,
    )
    return {"terminal_fingerprint": pin, "entry": entry}
