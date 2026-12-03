"""Route declared source changes to model checks and judge calibration."""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from itertools import batched
from pathlib import Path
from typing import Any

from .artifacts import (
    PLAN_BYTES,
    RECORD_BYTES,
    ArtifactError,
    _fields,
    _fingerprint,
    _identifier,
    encode_artifact,
    validate_json,
)

REQUEST_SCHEMA = "open-evals-change-impact-request-v1"
RECORD_SCHEMA = "open-evals-change-impact-report-v1"
BASELINE_REQUEST_SCHEMA = "open-evals-change-impact-request-v2"
BASELINE_RECORD_SCHEMA = "open-evals-change-impact-report-v2"
_PIN = re.compile(r"[a-f0-9]{64}")
_MAX_CHANGED_PATHS = 8_192
_MAX_POLICY_ENTRIES = 512
_MAX_RULES = 256


def normalize_path(path: str | Path) -> str:
    normalized = str(path).replace("\\", "/")
    while normalized.startswith("./"):
        normalized = normalized[2:]
    return normalized


@dataclass(frozen=True)
class PathSelector:
    paths: frozenset[str] = frozenset()
    prefixes: tuple[str, ...] = ()

    def matches(self, path: str) -> bool:
        return path in self.paths or path.startswith(self.prefixes)


def summarize_change_impact(
    paths: Iterable[str | Path],
    *,
    behavior: PathSelector,
    instrument: PathSelector,
    static: PathSelector,
    model_targets_for_path: Callable[[str], Iterable[str]],
    calibration_targets_for_path: Callable[[str], Iterable[str]],
) -> dict[str, Any]:
    normalized = [normalize_path(path) for path in paths]
    instruments = [path for path in normalized if instrument.matches(path)]
    instrument_set = set(instruments)
    targets_by_path = {
        path: tuple(model_targets_for_path(path)) for path in dict.fromkeys(normalized)
    }
    calibration_by_path = {
        path: tuple(calibration_targets_for_path(path))
        for path in dict.fromkeys(instruments)
    }
    slugs = sorted({slug for targets in targets_by_path.values() for slug in targets})
    unmapped = [
        path
        for path in normalized
        if behavior.matches(path)
        and path not in instrument_set
        and not targets_by_path[path]
    ]
    unmapped_instruments = [
        path for path in instruments if not calibration_by_path[path]
    ]
    return {
        "changed_paths": normalized,
        "model_eval_slugs": slugs,
        "static_validation_only": [path for path in normalized if static.matches(path)],
        "judge_calibration_required": bool(instruments),
        "judge_instrument_paths": instruments,
        "judge_calibration_slugs": sorted(
            {slug for targets in calibration_by_path.values() for slug in targets}
        ),
        "unmapped_behavior_paths": unmapped,
        "unmapped_judge_instrument_paths": unmapped_instruments,
        "blocked": bool(unmapped or unmapped_instruments),
        "reason": "changed_ai_behavior" if slugs else "no_target_behavior_change",
    }


def targets_from_keyed_diff(
    *,
    path: str,
    diff: str | None,
    read_source: Callable[[], str],
    header_pattern: re.Pattern[str],
    targets_by_key: Mapping[str, str],
) -> list[str]:
    """Map added lines to the current named blocks of one trusted source file."""
    added = []
    active = False
    current = 0
    old_remaining = new_remaining = 0
    markers = {f"+++ b/{path}", f"+++ {path}"}
    for raw in (diff or "").split("\n"):
        line = raw.removesuffix("\r")
        if old_remaining or new_remaining:
            # Inside a hunk, the first character classifies the line and the rest is source text.
            if line.startswith("\\ "):
                continue
            kind = line[:1]
            if kind not in (" ", "+", "-"):
                return []
            if kind == "+" and active:
                added.append(current)
            if kind != "+":
                old_remaining -= 1
            if kind != "-":
                new_remaining -= 1
                current += 1
            if old_remaining < 0 or new_remaining < 0:
                return []
            continue
        if line.startswith("+++ "):
            active = line.partition("\t")[0] in markers
        elif line.startswith(("diff --git ", "--- ")):
            active = False
        elif hunk := re.match(r"@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@", line):
            old_count, new_start, new_count = hunk.groups()
            old_remaining = int(old_count or 1)
            current = int(new_start)
            new_remaining = int(new_count or 1)
    if old_remaining or new_remaining or not added:
        return []
    headers = []
    for number, line in enumerate(read_source().split("\n"), 1):
        match = header_pattern.match(line.removesuffix("\r"))
        if match:
            headers.append((number, match.group(1)))
    targets = set()
    for index, (start, key) in enumerate(headers):
        end = headers[index + 1][0] if index + 1 < len(headers) else 10**9 + 1
        if key in targets_by_key and any(start <= line < end for line in added):
            targets.add(targets_by_key[key])
    return sorted(targets)


def _bounded(value: Any, limit: int) -> bytes:
    try:
        validate_json(value)
        encoded = encode_artifact(value)
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc
    if len(encoded) > limit:
        raise ArtifactError("artifact_too_large")
    return encoded


def _exact(value: Any, fields: set[str]) -> dict[str, Any]:
    return _fields(value, fields, fields)


def _bounded_list(value: Any, maximum: int) -> list[Any]:
    if not isinstance(value, list) or len(value) > maximum:
        raise ArtifactError("change_impact_size_outside_limits")
    return value


def _path(value: Any, *, prefix: bool = False) -> str:
    if (
        not isinstance(value, str)
        or len(value) > 1024
        or any(ord(c) < 32 for c in value)
    ):
        raise ArtifactError("invalid_change_impact_path")
    normalized = normalize_path(value)
    parts = (normalized.removesuffix("/") if prefix else normalized).split("/")
    if any(part in {"", ".", ".."} for part in parts) or ":" in normalized:
        raise ArtifactError("invalid_change_impact_path")
    return normalized


def _selector(value: Any) -> PathSelector:
    raw = _exact(value, {"paths", "prefixes"})
    return PathSelector(
        frozenset(
            _path(path) for path in _bounded_list(raw["paths"], _MAX_POLICY_ENTRIES)
        ),
        tuple(
            _path(path, prefix=True)
            for path in _bounded_list(raw["prefixes"], _MAX_POLICY_ENTRIES)
        ),
    )


def _rules(value: Any) -> list[tuple[PathSelector, tuple[str, ...]]]:
    rules = []
    for raw in _bounded_list(value, _MAX_RULES):
        rule = _exact(raw, {"match", "targets"})
        selector = _selector(rule["match"])
        if not (selector.paths or selector.prefixes):
            raise ArtifactError("empty_change_impact_rule")
        targets = tuple(
            _identifier(target)
            for target in _bounded_list(rule["targets"], _MAX_POLICY_ENTRIES)
        )
        rules.append((selector, targets))
    return rules


def project_change_impact(
    value: Any, *, baseline_directory: Path | None = None
) -> dict[str, Any]:
    fields = {"schema", "changed_paths", "policy"}
    schema = value.get("schema") if isinstance(value, dict) else None
    pinned = schema == BASELINE_REQUEST_SCHEMA
    if schema not in (REQUEST_SCHEMA, BASELINE_REQUEST_SCHEMA):
        raise ArtifactError("unsupported_change_impact_request")
    if pinned:
        fields.add("calibration_baseline_pins")
    request = _exact(json.loads(_bounded(value, PLAN_BYTES)), fields)
    policy = _exact(
        request["policy"],
        {"behavior", "instrument", "static", "model_routes", "calibration_routes"},
    )
    paths = [
        _path(path)
        for path in _bounded_list(request["changed_paths"], _MAX_CHANGED_PATHS)
    ]
    model_rules = _rules(policy["model_routes"])
    instrument = _selector(policy["instrument"])
    if baseline_directory is not None:
        from .calibration.baselines import baseline_routes_for_paths

        if policy["calibration_routes"] != []:
            raise ArtifactError("calibration_baseline_routes_already_declared")
        if pinned and request["calibration_baseline_pins"] != {}:
            raise ArtifactError("calibration_baseline_pins_already_declared")
        targets, pins = baseline_routes_for_paths(
            directory=baseline_directory,
            changed_paths=(path for path in paths if instrument.matches(path)),
        )
        policy["calibration_routes"] = _capture_routes(
            sorted(targets), targets.__getitem__
        )
        if pinned:
            request["calibration_baseline_pins"] = pins
        _bounded(request, PLAN_BYTES)
    calibration_rules = _rules(policy["calibration_routes"])
    summary = summarize_change_impact(
        paths,
        behavior=_selector(policy["behavior"]),
        instrument=instrument,
        static=_selector(policy["static"]),
        model_targets_for_path=lambda path: next(
            (targets for selector, targets in model_rules if selector.matches(path)), ()
        ),
        calibration_targets_for_path=lambda path: (
            slug
            for selector, slugs in calibration_rules
            if selector.matches(path)
            for slug in slugs
        ),
    )
    if pinned:
        pins = request["calibration_baseline_pins"]
        if (
            not isinstance(pins, dict)
            or pins.keys() != set(summary["judge_calibration_slugs"])
            or any(
                not isinstance(pin, str) or not _PIN.fullmatch(pin)
                for pin in pins.values()
            )
        ):
            raise ArtifactError("invalid_change_impact_calibration_baseline_pins")
    body = {
        "schema": BASELINE_RECORD_SCHEMA if pinned else RECORD_SCHEMA,
        "request": request,
        "request_fingerprint": _fingerprint(request),
        **summary,
        "decision": "fail" if summary["blocked"] else "pass",
    }
    record = {**body, "fingerprint": _fingerprint(body)}
    _bounded(record, RECORD_BYTES - 1024)
    return record


def _capture_routes(
    points: Iterable[str], resolve: Callable[[str], Iterable[str]]
) -> list[dict[str, Any]]:
    groups: dict[tuple[str, ...], list[str]] = {}
    for path in points:
        targets = tuple(sorted(set(resolve(path))))
        if targets:
            groups.setdefault(targets, []).append(path)
    return [
        {"match": {"paths": list(paths), "prefixes": []}, "targets": list(targets)}
        for targets, matches in sorted(groups.items())
        for paths in batched(matches, _MAX_POLICY_ENTRIES)
    ]


def capture_change_impact(
    paths: Iterable[str | Path],
    *,
    behavior: PathSelector,
    instrument: PathSelector,
    static: PathSelector,
    model_targets_for_path: Callable[[str], Iterable[str]],
    calibration_targets_for_path: Callable[[str], Iterable[str]],
) -> dict[str, Any]:
    """Freeze an embedded adapter's resolved routes as a replayable report."""
    normalized = _bounded_list(
        [normalize_path(path) for path in paths], _MAX_CHANGED_PATHS
    )
    unique = tuple(dict.fromkeys(normalized))

    def selector(value: PathSelector) -> dict:
        return {"paths": sorted(value.paths), "prefixes": list(value.prefixes)}

    return project_change_impact(
        {
            "schema": REQUEST_SCHEMA,
            "changed_paths": normalized,
            "policy": {
                "behavior": selector(behavior),
                "instrument": selector(instrument),
                "static": selector(static),
                "model_routes": _capture_routes(unique, model_targets_for_path),
                "calibration_routes": _capture_routes(
                    (path for path in unique if instrument.matches(path)),
                    calibration_targets_for_path,
                ),
            },
        }
    )


def verify_change_impact(
    value: Any, *, baseline_directory: Path | None = None
) -> dict[str, Any]:
    _bounded(value, RECORD_BYTES)
    request = _exact(value, {"record", "expected_request_fingerprint"})
    record = request["record"]
    if not isinstance(record, dict) or record.get("schema") not in (
        RECORD_SCHEMA,
        BASELINE_RECORD_SCHEMA,
    ):
        raise ArtifactError("unsupported_change_impact_record")
    if record.get("request_fingerprint") != request["expected_request_fingerprint"]:
        raise ArtifactError("change_impact_expected_request_mismatch")
    expected = project_change_impact(record.get("request"))
    if encode_artifact(expected) != encode_artifact(record):
        raise ArtifactError("change_impact_record_replay_mismatch")
    if baseline_directory is not None:
        if expected["schema"] != BASELINE_RECORD_SCHEMA:
            raise ArtifactError("change_impact_calibration_baseline_pins_required")
        original = expected["request"]
        current = project_change_impact(
            {
                **original,
                "policy": {**original["policy"], "calibration_routes": []},
                "calibration_baseline_pins": {},
            },
            baseline_directory=baseline_directory,
        )
        if current["request_fingerprint"] != expected["request_fingerprint"]:
            raise ArtifactError("change_impact_calibration_baseline_inventory_changed")
    return {
        "verified": True,
        "fingerprint": expected["fingerprint"],
        "decision": expected["decision"],
        **(
            {"calibration_baselines_verified": True}
            if baseline_directory is not None
            else {}
        ),
    }
