"""Plan aggregate operator alerts from replayed terminal release evidence."""

from __future__ import annotations

from typing import Any

from ..artifacts import PLAN_BYTES, ArtifactError
from .inspect_release import KIND as INSPECT_AI_RELEASE
from .release import _PIN, _bounded_source_artifact, _digest, _exact, _identity
from .release_evidence import CHECK_BYTES, SYSTEM_CHECK_BYTES, check_release_evidence
from .suite_window import (
    KIND as SCHEDULED_SUITE,
    verify_suite_window_observation_identity,
)
from .system_replay import PROMPT_EXPERIMENT_KINDS

SCHEMA = "open-evals-release-alerts-v1"
HISTORY_BYTES = 4 * PLAN_BYTES
REQUEST_BYTES = CHECK_BYTES + HISTORY_BYTES + PLAN_BYTES
SYSTEM_REQUEST_BYTES = SYSTEM_CHECK_BYTES + HISTORY_BYTES + PLAN_BYTES
RELEASE_FIELDS = {
    "release_id",
    "observed_at_ms",
    "evidence",
    "expected_report_fingerprint",
}
_TRIGGERS = {
    "impact_blocked",
    "comparison_failed",
    "critical_regression",
    "calibration_failed",
    "comparison_missing",
    "calibration_missing",
    "repeatability_failed",
    "runtime_unavailable",
    "experiment_budget_exceeded",
    "scheduled_suite_missed",
}
_SEVERITIES = ("high", "critical")
_RECORD_FIELDS = {
    "schema",
    "scope",
    "policy_fingerprint",
    "release_id",
    "observed_at_ms",
    "report_ref",
    "release_decision",
    "history_fingerprints",
    "signals",
    "fingerprint",
}
_SIGNAL_FIELDS = {
    "trigger",
    "target_ref",
    "severity",
    "disposition",
    "route",
    "idempotency_key",
    "consecutive_observations",
    "metrics",
}


def _integer(value: Any, minimum: int, maximum: int) -> int:
    if type(value) is not int or not minimum <= value <= maximum:
        raise ArtifactError("invalid_release_alert_integer")
    return value


def _policy(value: Any) -> dict:
    policy = _exact(
        value, {"scope", "revision", "cooldown_seconds", "escalate_after", "routes"}
    )
    _identity(policy["scope"])
    _identity(policy["revision"])
    _integer(policy["cooldown_seconds"], 0, 604_800)
    _integer(policy["escalate_after"], 2, 32)
    for route in _exact(policy["routes"], set(_SEVERITIES)).values():
        _identity(route)
    return policy


def _signal_key(signal: dict) -> tuple[str, str | None]:
    return signal["trigger"], signal["target_ref"]


def _delivery_key(policy_pin: str, release_id: str, key: tuple) -> str:
    return "eval-alert:" + _digest([policy_pin, release_id, *key])


def _position(record: dict) -> tuple[int, str]:
    return record["observed_at_ms"], record["release_id"]


def _history(value: Any, policy: dict, policy_pin: str) -> list[dict]:
    if not isinstance(value, list) or len(value) > 32:
        raise ArtifactError("invalid_release_alert_history")
    _bounded_source_artifact(value, HISTORY_BYTES)
    records = []
    releases = set()
    for item in value:
        source = _exact(item, {"record", "expected_fingerprint"})
        record = _exact(source["record"], _RECORD_FIELDS)
        expected = _identity(source["expected_fingerprint"], _PIN)
        if (
            record["schema"] != SCHEMA
            or record["scope"] != policy["scope"]
            or record["policy_fingerprint"] != policy_pin
            or record["fingerprint"] != expected
            or _digest(
                {key: value for key, value in record.items() if key != "fingerprint"}
            )
            != expected
        ):
            raise ArtifactError("release_alert_history_pin_mismatch")
        release_id = _identity(record["release_id"])
        _integer(record["observed_at_ms"], 0, 253_402_300_799_999)
        if release_id in releases or (
            records and _position(record) <= _position(records[-1])
        ):
            raise ArtifactError("release_alert_history_not_ordered")
        releases.add(release_id)
        for pin in _exact(
            record["report_ref"], {"plan_fingerprint", "report_fingerprint"}
        ).values():
            _identity(pin, _PIN)
        pins = record["history_fingerprints"]
        if not isinstance(pins, list) or len(pins) > 32:
            raise ArtifactError("invalid_release_alert_history")
        for pin in pins:
            _identity(pin, _PIN)
        if records and (not pins or pins[-1] != records[-1]["fingerprint"]):
            raise ArtifactError("release_alert_history_gap")
        signals = record["signals"]
        if not isinstance(signals, list) or len(signals) > 128:
            raise ArtifactError("invalid_release_alert_history_signals")
        if record["release_decision"] not in ("pass", "fail") or bool(signals) != (
            record["release_decision"] == "fail"
        ):
            raise ArtifactError("invalid_release_alert_history_decision")
        keys = set()
        for raw in signals:
            signal = _exact(raw, _SIGNAL_FIELDS)
            if (
                not isinstance(signal["trigger"], str)
                or signal["trigger"] not in _TRIGGERS
                or signal["severity"] not in _SEVERITIES
            ):
                raise ArtifactError("invalid_release_alert_history_signal")
            if signal["target_ref"] is not None:
                _identity(signal["target_ref"], _PIN)
            key = _signal_key(signal)
            severity = signal["severity"]
            if (
                key in keys
                or signal["disposition"] not in ("route", "cooldown")
                or signal["route"]
                != (
                    policy["routes"][severity]
                    if signal["disposition"] == "route"
                    else None
                )
                or signal["idempotency_key"]
                != _delivery_key(policy_pin, release_id, key)
            ):
                raise ArtifactError("invalid_release_alert_history_signal")
            _integer(signal["consecutive_observations"], 1, 33)
            _validate_metrics(signal["metrics"])
            keys.add(key)
        records.append(record)
    return records


def _validate_metrics(value: Any) -> None:
    if value == {}:
        return
    metrics = _exact(value, {"critical_regressions", "score_delta"})
    _integer(metrics["critical_regressions"], 0, 1_000_000)
    delta = metrics["score_delta"]
    if type(delta) not in (int, float) or not -100 <= delta <= 100:
        raise ArtifactError("invalid_release_alert_metrics")


def _findings(report: dict, evidence: dict) -> list[tuple[str, str | None, str, dict]]:
    findings = []
    if report["impact_decision"] != "pass":
        findings.append(("impact_blocked", None, "high", {}))
    for target, outcome in sorted(report["comparisons"].items()):
        if outcome["decision"] == "pass":
            continue
        metrics = {}
        kind = outcome.get("kind", "engine")
        record = evidence["comparisons"][target]["record"]
        if kind == SCHEDULED_SUITE and record["status"] == "missed":
            findings.append(("scheduled_suite_missed", target, "high", {}))
            continue
        if kind in PROMPT_EXPERIMENT_KINDS and {
            "cost_guardrail_exceeded",
            "latency_guardrail_exceeded",
        }.intersection(record["reasons"]):
            findings.append(("experiment_budget_exceeded", target, "high", {}))
            continue
        if kind == "system-study" and record["comparisonFingerprint"] is None:
            findings.append(("runtime_unavailable", target, "high", {}))
            continue
        if (
            kind in ("system", "system-study")
            and "required_repeatability_not_passed"
            in (record["report"]["reasons"] if kind == "system" else record.get("reasons", []))
        ):
            findings.append(("repeatability_failed", target, "high", {}))
            continue
        if kind == INSPECT_AI_RELEASE and record["comparison_decision"] == "fail":
            record = evidence["comparisons"][target]["comparison"]["record"]
            kind = "engine"
        if kind == "engine":
            details = record.get("comparison", record)["report"]
            metrics = {
                key: details[key] for key in ("critical_regressions", "score_delta")
            }
        critical = bool(metrics.get("critical_regressions"))
        findings.append(
            (
                "critical_regression" if critical else "comparison_failed",
                target,
                "critical" if critical else "high",
                metrics,
            )
        )
    for target, outcome in sorted(report["calibrations"].items()):
        if outcome["decision"] != "pass":
            findings.append(("calibration_failed", target, "high", {}))
    for key, trigger in (
        ("missing_comparisons", "comparison_missing"),
        ("missing_calibrations", "calibration_missing"),
    ):
        findings.extend((trigger, target, "high", {}) for target in report[key])
    return findings


def plan_release_alerts(
    value: Any, *, load_gym_runner=None, system_verifier=None
) -> dict:
    """Replay terminal evidence and produce deduplicated notification intents."""
    request = _exact(value, RELEASE_FIELDS | {"policy", "history"})
    policy = _policy(request["policy"])
    history = _history(request["history"], policy, _digest(policy))
    report = _verified_report(request, load_gym_runner, system_verifier)
    return _plan_verified_report(request, policy, history, report)


def _verified_report(request: dict, load_gym_runner, system_verifier) -> dict:
    _identity(request["release_id"])
    _integer(request["observed_at_ms"], 0, 253_402_300_799_999)
    expected = _identity(request["expected_report_fingerprint"], _PIN)
    report = check_release_evidence(
        request["evidence"],
        load_gym_runner=load_gym_runner,
        system_verifier=system_verifier,
    )
    if report["fingerprint"] != expected:
        raise ArtifactError("release_alert_report_pin_mismatch")
    verify_suite_window_observation_identity(request, report)
    return report


def _plan_verified_report(
    request: dict,
    policy: dict,
    history: list[dict],
    report: dict,
    *,
    earlier_routes: dict | None = None,
) -> dict:
    policy_pin = _digest(policy)
    release_id = request["release_id"]
    observed_at = request["observed_at_ms"]
    report_ref = {
        "plan_fingerprint": report["plan_fingerprint"],
        "report_fingerprint": report["fingerprint"],
    }
    for record in history:
        if record["release_id"] == release_id:
            if (
                record["observed_at_ms"] != observed_at
                or record["report_ref"] != report_ref
            ):
                raise ArtifactError("release_alert_identity_reused")
            return record
    if history and (observed_at, release_id) <= _position(history[-1]):
        raise ArtifactError("release_alert_observation_not_after_history")
    findings = _findings(report, request["evidence"])
    if len(findings) > 128:
        raise ArtifactError("release_alert_signal_limit_exceeded")
    signals = []
    previous = [
        (
            record["observed_at_ms"],
            {_signal_key(item): item for item in record["signals"]},
        )
        for record in reversed(history)
    ]
    for trigger, target, severity, metrics in findings:
        target_ref = _digest([policy["scope"], target]) if target is not None else None
        key = (trigger, target_ref)
        consecutive = 1
        for _, index in previous:
            if key not in index:
                break
            consecutive += 1
        if consecutive >= policy["escalate_after"]:
            severity = "critical"
        last_route = next(
            (
                (at, index[key])
                for at, index in previous
                if key in index and index[key]["disposition"] == "route"
            ),
            (earlier_routes or {}).get(key),
        )
        elevated = (
            last_route is not None
            and severity == "critical"
            and last_route[1]["severity"] == "high"
        )
        cooled = (
            last_route is not None
            and not elevated
            and observed_at - last_route[0] < policy["cooldown_seconds"] * 1000
        )
        signals.append(
            {
                "trigger": trigger,
                "target_ref": target_ref,
                "metrics": metrics,
                "severity": severity,
                "disposition": "cooldown" if cooled else "route",
                "route": None if cooled else policy["routes"][severity],
                "idempotency_key": _delivery_key(policy_pin, release_id, key),
                "consecutive_observations": consecutive,
            }
        )
    result = {
        "schema": SCHEMA,
        "scope": policy["scope"],
        "policy_fingerprint": policy_pin,
        "release_id": release_id,
        "observed_at_ms": observed_at,
        "report_ref": report_ref,
        "release_decision": report["decision"],
        "signals": signals,
        "history_fingerprints": [record["fingerprint"] for record in history],
    }
    return {**result, "fingerprint": _digest(result)}
