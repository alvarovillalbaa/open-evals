"""Compare controlled terminal FAPO runs without loading code or calling providers."""

from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime
from statistics import mean
from typing import Any

from .artifacts import (
    RECORD_BYTES,
    ArtifactError,
    _fingerprint,
    parse_artifact,
    validate_json,
)
from .calibration.paired import CalibrationCohortExclusions
from .comparison import ComparisonKey, Measurement, build_flip_matrix
from .comparison.release import (
    _bounded_source_artifact,
    _identity,
    _score,
    summarize_paired_release,
)

COMPARE_BYTES = 2 * RECORD_BYTES
REQUEST_SCHEMA = "open-evals-fapo-comparison-request-v1"
REPORT_SCHEMA = "open-evals-fapo-comparison-report-v1"
RELEASE_KIND = "fapo"
RELEASE_PLAN_SCHEMA = "open-evals-fapo-release-plan-v1"
_ARMS = ("baseline", "candidate")
_HASH = re.compile(r"[0-9a-f]{64}")
_ARTIFACTS = {
    "progress.json",
    "results.jsonl",
    "run_config.json",
    "run_identity.json",
    "summary.md",
}
_MANIFEST = "run_manifest.json"
_PERMANENT = ("dataset", "split", "scorer", "metric")
_DIMENSIONS = (
    "prompts",
    "skills",
    "chain_parameters",
    "chain_structure",
    "provider",
    "model",
    "sampling",
    "mcp_capabilities",
)
_RESOLVED = {"provider", "model", "sampling", "mcp_capabilities"}


def _exact(value: Any, fields: set[str], error: str) -> dict:
    if not isinstance(value, dict) or value.keys() != fields:
        raise ArtifactError(error)
    return value


def _pin(value: Any, *, prefixed: bool = True) -> str:
    if prefixed and isinstance(value, str) and value.startswith("sha256:"):
        value = value[7:]
    elif prefixed:
        raise ArtifactError("invalid_fapo_digest")
    if not isinstance(value, str) or not _HASH.fullmatch(value):
        raise ArtifactError("invalid_fapo_digest")
    return value


def _sha(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def _fapo_hash(value: Any) -> str:
    # The upstream hash preserves numeric spelling such as 1.0.
    try:
        validate_json(value)
        raw = json.dumps(
            value,
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
            allow_nan=False,
        ).encode("utf-8")
    except UnicodeError as exc:
        raise ArtifactError("invalid_fapo_identity") from exc
    return "sha256:" + _sha(raw)


def _text(value: Any) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > 1024:
        raise ArtifactError("invalid_fapo_identity")
    return value


def _fact(value: Any, *, resolved: bool = False) -> dict:
    if not isinstance(value, dict) or value.get("status") != "available":
        raise ArtifactError("fapo_comparison_control_unavailable")
    fields = (
        {"status", "fingerprint", "resolved"} if resolved else {"status", "fingerprint"}
    )
    _exact(value, fields, "invalid_fapo_identity")
    _pin(value["fingerprint"])
    if resolved and not isinstance(value["resolved"], dict):
        raise ArtifactError("invalid_fapo_identity")
    return value


def _read_identity(value: Any) -> dict:
    error = "invalid_fapo_identity"
    identity = _exact(
        value,
        {
            "schema_version",
            "declared_variant_dimensions",
            "always_controls",
            "control_dimensions",
            "variants",
            "identity_fingerprint",
        },
        error,
    )
    if identity["schema_version"] != "fafo-run-identity-v1":
        raise ArtifactError(error)
    declared = identity["declared_variant_dimensions"]
    if (
        not isinstance(declared, list)
        or any(not isinstance(key, str) or key not in _DIMENSIONS for key in declared)
        or declared != [key for key in _DIMENSIONS if key in declared]
    ):
        raise ArtifactError(error)
    always = _exact(
        identity["always_controls"],
        {
            "ordered_case_ids",
            "ordered_case_ids_fingerprint",
            "case_id_set_fingerprint",
            "dataset_path",
            *_PERMANENT,
        },
        error,
    )
    raw_rows = always["ordered_case_ids"]
    if not isinstance(raw_rows, list) or not 1 <= len(raw_rows) <= 4096:
        raise ArtifactError(error)
    rows = [_text(case_id) for case_id in raw_rows]
    if len(set(rows)) != len(rows):
        raise ArtifactError(error)
    for key, identifiers in (("ordered_case_ids", rows), ("case_id_set", sorted(rows))):
        if always[f"{key}_fingerprint"] != _fapo_hash(
            {"kind": key, "value": identifiers}
        ):
            raise ArtifactError(error)
    _text(always["dataset_path"])
    for key in _PERMANENT:
        _fact(always[key])
    controls = _exact(
        identity["control_dimensions"], set(_DIMENSIONS) - set(declared), error
    )
    variants = _exact(identity["variants"], set(declared), error)
    for key, fact in (controls | variants).items():
        _fact(fact, resolved=key in _RESOLVED)
    payload = {
        key: item for key, item in identity.items() if key != "identity_fingerprint"
    }
    if identity["identity_fingerprint"] != _fapo_hash(payload):
        raise ArtifactError("fapo_identity_digest_mismatch")
    return identity


def _read_files(value: Any) -> tuple[dict[str, bytes], str]:
    archive = _exact(
        value, {"files", "expected_manifest_sha256"}, "invalid_fapo_archive"
    )
    expected = _pin(archive["expected_manifest_sha256"], prefixed=False)
    files = _exact(
        archive["files"], _ARTIFACTS | {_MANIFEST}, "invalid_fapo_archive_inventory"
    )
    raw = {}
    remaining = RECORD_BYTES
    for name, content in files.items():
        if not isinstance(content, str):
            raise ArtifactError("invalid_fapo_archive")
        try:
            encoded = content.encode("utf-8")
        except UnicodeError as exc:
            raise ArtifactError("invalid_fapo_archive") from exc
        remaining -= len(encoded)
        if remaining < 0:
            raise ArtifactError("artifact_too_large")
        raw[name] = encoded
    if _sha(raw[_MANIFEST]) != expected:
        raise ArtifactError("fapo_manifest_pin_mismatch")
    return raw, expected


def _archive(value: Any) -> tuple[dict, dict, dict[str, float]]:
    raw, manifest_pin = _read_files(value)
    manifest = parse_artifact(raw[_MANIFEST], RECORD_BYTES)
    _exact(
        manifest,
        {
            "schema_version",
            "hash_algorithm",
            "run_id",
            "status",
            "run_identity_fingerprint",
            "ordered_case_ids_fingerprint",
            "result_count",
            "successful_result_count",
            "failed_result_count",
            "artifacts",
        },
        "invalid_fapo_manifest",
    )
    if (
        manifest["schema_version"] != "fafo-run-bundle-manifest-v1"
        or manifest["hash_algorithm"] != "sha256"
    ):
        raise ArtifactError("invalid_fapo_manifest")
    listed = _exact(manifest["artifacts"], _ARTIFACTS, "invalid_fapo_archive_inventory")
    for name, entry in listed.items():
        entry = _exact(entry, {"bytes", "sha256"}, "invalid_fapo_manifest")
        if (
            type(entry["bytes"]) is not int
            or entry["bytes"] != len(raw[name])
            or _pin(entry["sha256"]) != _sha(raw[name])
        ):
            raise ArtifactError("fapo_bundle_file_mismatch")
    if manifest["status"] != "completed":
        raise ArtifactError("fapo_run_not_completed")

    identity = _read_identity(parse_artifact(raw["run_identity.json"], RECORD_BYTES))
    always = identity["always_controls"]
    rows = always["ordered_case_ids"]
    run_id = _text(manifest["run_id"])
    config = parse_artifact(raw["run_config.json"], RECORD_BYTES)
    progress = parse_artifact(raw["progress.json"], RECORD_BYTES)
    if (
        not isinstance(config, dict)
        or not isinstance(progress, dict)
        or config.get("run_id") != run_id
        or progress.get("run_id") != run_id
        or config.get("dataset_path") != always["dataset_path"]
        or manifest["run_identity_fingerprint"] != identity["identity_fingerprint"]
        or manifest["ordered_case_ids_fingerprint"]
        != always["ordered_case_ids_fingerprint"]
    ):
        raise ArtifactError("fapo_archive_cross_link_mismatch")
    counts = {
        "result_count": len(rows),
        "successful_result_count": len(rows),
        "failed_result_count": 0,
    }
    progress_counts = dict.fromkeys(
        ("total_cases", "completed_cases", "successful_cases"), len(rows)
    )
    if (
        any(
            type(manifest[key]) is not int or manifest[key] != count
            for key, count in counts.items()
        )
        or any(
            type(progress.get(key)) is not int or progress[key] != count
            for key, count in progress_counts.items()
        )
        or progress.get("status") != "completed"
        or progress.get("attempted_case_ids") != rows
        or progress.get("successful_case_ids") != rows
        or progress.get("failed_case_ids") != []
        or progress.get("in_flight_case_ids") != []
    ):
        raise ArtifactError("fapo_archive_coverage_mismatch")
    lines = raw["results.jsonl"].splitlines()
    if len(lines) != len(rows):
        raise ArtifactError("fapo_archive_coverage_mismatch")
    scores = {}
    for row_id, line in zip(rows, lines, strict=True):
        entry = parse_artifact(line, RECORD_BYTES)
        if (
            not isinstance(entry, dict)
            or entry.get("case_id") != row_id
            or entry.get("execution_status") != "succeeded"
        ):
            raise ArtifactError("fapo_archive_coverage_mismatch")
        scores[row_id] = _score(entry.get("composite_score"))
    return (
        {
            "manifest_sha256": manifest_pin,
            "identity_sha256": _pin(identity["identity_fingerprint"]),
            "results_sha256": _pin(listed["results.jsonl"]["sha256"]),
            "tenant": _text(config.get("tenant_id")),
            "run_id": run_id,
            "started_at": progress.get("started_at"),
        },
        identity,
        scores,
    )


def _policy(value: Any) -> dict[str, float]:
    policy = _exact(
        value,
        {"row_threshold", "absolute_threshold", "maximum_regression"},
        "invalid_fapo_comparison_policy",
    )
    return {key: _score(score) for key, score in policy.items()}


def _distinct_runs(left: dict, right: dict) -> bool:
    if left["tenant"] != right["tenant"]:
        return False
    if left["run_id"] != right["run_id"]:
        return True
    # Upstream auto-generated run IDs encode epoch seconds, so separate
    # executions can share an ID when they start within the same second.
    tenant = left["tenant"].replace("_", "-")
    prefix = f"hephaestus-{tenant}-"
    run_id = left["run_id"]
    suffix = run_id.removeprefix(prefix)
    if (
        suffix == run_id
        or not re.fullmatch(r"(?:0|[1-9a-z][0-9a-z]{0,11})", suffix)
        or left["manifest_sha256"] == right["manifest_sha256"]
    ):
        return False
    try:
        times = [datetime.fromisoformat(arm["started_at"]) for arm in (left, right)]
        return times[0] != times[1] and all(
            time.tzinfo is not None and int(time.timestamp()) == int(suffix, 36)
            for time in times
        )
    except (TypeError, ValueError, OverflowError, OSError):
        return False


def _compare(value: Any) -> tuple[dict, CalibrationCohortExclusions]:
    request = _exact(value, {"schema", *_ARMS, "policy"}, "invalid_fapo_comparison")
    if request["schema"] != REQUEST_SCHEMA:
        raise ArtifactError("invalid_fapo_comparison")
    _bounded_source_artifact(request, COMPARE_BYTES)
    policy = _policy(request["policy"])
    base, left, before = _archive(request["baseline"])
    candidate, right, after = _archive(request["candidate"])
    if not _distinct_runs(base, candidate):
        raise ArtifactError("fapo_comparison_run_mismatch")
    if any(
        left[key] != right[key]
        for key in (
            "always_controls",
            "control_dimensions",
            "declared_variant_dimensions",
        )
    ):
        raise ArtifactError("fapo_comparison_controls_mismatch")
    changed = [
        key
        for key in left["declared_variant_dimensions"]
        if left["variants"][key] != right["variants"][key]
    ]
    if not changed:
        raise ArtifactError("fapo_comparison_variant_required")

    def measurements(scores: dict[str, float]) -> list[Measurement]:
        return [
            Measurement(
                ComparisonKey(row, "fapo-composite"),
                score >= policy["row_threshold"],
                score,
            )
            for row, score in scores.items()
        ]

    summary = summarize_paired_release(
        build_flip_matrix(measurements(before), measurements(after)),
        baseline_score=mean(before.values()),
        candidate_score=mean(after.values()),
        candidate_gate_passed=True,
        absolute_threshold=policy["absolute_threshold"],
        maximum_regression=policy["maximum_regression"],
    )
    report = {
        "schema": REPORT_SCHEMA,
        "baseline": {key: base[key] for key in ("manifest_sha256", "identity_sha256")},
        "candidate": {
            key: candidate[key] for key in ("manifest_sha256", "identity_sha256")
        },
        "policy": policy,
        "changed_variant_dimensions": changed,
        "decision": "pass" if summary["passed"] else "fail",
        "summary": summary,
    }
    evidence = {
        arm[key]
        for arm in (base, candidate)
        for key in ("manifest_sha256", "identity_sha256", "results_sha256")
    }
    shared = left["always_controls"]
    evidence.update(_pin(shared[key]["fingerprint"]) for key in ("dataset", "split"))
    return (
        {**report, "fingerprint": _fingerprint(report)},
        CalibrationCohortExclusions(frozenset(before), frozenset(evidence)),
    )


def compare_fapo_archives(value: Any) -> dict:
    """Apply a matched release policy to an independently pinned pair of complete runs."""
    report, _ = _compare(value)
    return report


def prepare_fapo_release(value: Any) -> dict:
    """Bind a release target to its selected archives and permitted changes."""
    error = "invalid_fapo_release_plan"
    draft = _exact(
        value,
        {"schema", "target", "manifests", "allowed_variant_dimensions", "policy"},
        error,
    )
    allowed = draft["allowed_variant_dimensions"]
    if (
        draft["schema"] != RELEASE_PLAN_SCHEMA
        or not isinstance(allowed, list)
        or not allowed
        or any(not isinstance(key, str) or key not in _DIMENSIONS for key in allowed)
        or len(set(allowed)) != len(allowed)
    ):
        raise ArtifactError(error)
    manifests = _exact(draft["manifests"], set(_ARMS), error)
    pins = {arm: _pin(manifests[arm], prefixed=False) for arm in _ARMS}
    if pins["baseline"] == pins["candidate"]:
        raise ArtifactError(error)
    plan = {
        "schema": RELEASE_PLAN_SCHEMA,
        "target": _identity(draft["target"]),
        "manifests": pins,
        "allowed_variant_dimensions": [key for key in _DIMENSIONS if key in allowed],
        "policy": _policy(draft["policy"]),
    }
    return {"plan": plan, "plan_fingerprint": _fingerprint(plan)}


def _compare_release_plan(
    plan: dict, sources: Any
) -> tuple[dict, CalibrationCohortExclusions]:
    archives = _exact(sources, set(_ARMS), "invalid_fapo_release_evidence")
    request = {
        "schema": REQUEST_SCHEMA,
        "policy": plan["policy"],
        **{
            arm: {
                "files": archives[arm],
                "expected_manifest_sha256": plan["manifests"][arm],
            }
            for arm in _ARMS
        },
    }
    replayed, cohort = _compare(request)
    if set(replayed["changed_variant_dimensions"]) - set(
        plan["allowed_variant_dimensions"]
    ):
        raise ArtifactError("fapo_release_variant_not_approved")
    return replayed, cohort


def replay_fapo_release(
    value: Any, target: str, expected: str
) -> tuple[dict, CalibrationCohortExclusions]:
    source = _exact(
        value,
        {
            "plan",
            "expected_plan_fingerprint",
            "record",
            "expected_record_fingerprint",
            "sources",
        },
        "invalid_fapo_release_evidence",
    )
    sealed = prepare_fapo_release(source["plan"])
    plan = sealed["plan"]
    if (
        plan != source["plan"]
        or source["expected_plan_fingerprint"] != expected
        or sealed["plan_fingerprint"] != expected
    ):
        raise ArtifactError("fapo_release_plan_pin_mismatch")
    if plan["target"] != target:
        raise ArtifactError("fapo_release_target_mismatch")
    replayed, cohort = _compare_release_plan(plan, source["sources"])
    if _pin(source["expected_record_fingerprint"], prefixed=False) != replayed[
        "fingerprint"
    ] or _bounded_source_artifact(
        source["record"], RECORD_BYTES
    ) != _bounded_source_artifact(replayed, RECORD_BYTES):
        raise ArtifactError("fapo_release_report_mismatch")
    return {
        "source_fingerprint": replayed["fingerprint"],
        "decision": replayed["decision"],
    }, cohort
