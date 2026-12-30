"""Seal and replay repeated checks against the same evaluation cohort."""

from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass
from hashlib import sha256
from typing import Any

from open_evals_engine.artifacts import (
    PLAN_BYTES,
    RECORD_BYTES,
    ArtifactError,
    encode_artifact,
)
from open_evals_engine.calibration.blind_review import (
    CAPTURE_REQUEST_SCHEMA,
    prepare_human_review,
)
from open_evals_engine.calibration.heldout import (
    QUALIFICATION_SCHEMA,
    SOURCE_QUALIFICATION_SCHEMA,
    verify_judge_calibration,
)
from open_evals_engine.calibration.pairwise_qualification import qualify_pairwise_judge
from open_evals_engine.calibration.pairwise_release import replay_pairwise_release
from open_evals_engine.calibration.stability import (
    compare_golden_calibration_paired,
    judge_stability_decision,
    label_agreement_decision,
)

PROTOCOL_SCHEMA = "open-evals-paired-calibration-protocol-v1"
EXACT_PROTOCOL_SCHEMA = "open-evals-paired-calibration-protocol-v2"
PROMPTFOO_GOLDEN_SCHEMA = "open-evals-paired-calibration-promptfoo-golden-protocol-v1"
RECORD_SCHEMA = "open-evals-paired-calibration-v1"
SUITE_PLAN_SCHEMA = "open-evals-paired-calibration-suite-plan-v1"
SUITE_REPORT_SCHEMA = "open-evals-paired-calibration-suite-report-v1"
MIXED_SUITE_PLAN_SCHEMA = "open-evals-calibration-suite-plan-v2"
MIXED_SUITE_REPORT_SCHEMA = "open-evals-calibration-suite-report-v2"
JUDGE_SCORE_CHECK = "judge-scores"
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}")
_PIN = re.compile(r"[a-f0-9]{64}")
_SIDES = ("baseline", "candidate")


@dataclass(frozen=True)
class CalibrationCohortExclusions:
    case_ids: frozenset[str]
    source_fingerprints: frozenset[str]
    evidence_fingerprints: frozenset[str] = frozenset()

    def require_disjoint(self, cohort: CalibrationCohortExclusions) -> None:
        if (
            self.case_ids & cohort.case_ids
            or self.source_fingerprints & cohort.source_fingerprints
            or self.evidence_fingerprints & cohort.evidence_fingerprints
        ):
            raise ArtifactError("calibration_release_cohort_overlap")


def _exact(value: Any, fields: set[str]) -> dict[str, Any]:
    if not isinstance(value, dict) or value.keys() != fields:
        raise ArtifactError("invalid_paired_calibration_fields")
    return value


def _identity(value: Any, pattern: re.Pattern[str]) -> str:
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise ArtifactError("invalid_paired_calibration_identity")
    return value


def _score(value: Any) -> float:
    if type(value) not in {int, float} or not 0 <= value <= 100:
        raise ArtifactError("invalid_paired_calibration_score")
    return float(value)


def _digest(value: Any) -> str:
    return sha256(encode_artifact(value)).hexdigest()


def prepare_pair_protocol(value: Any) -> dict[str, Any]:
    """Pin the cohort, instruments, threshold and run slots before scoring."""
    protocol = _exact(
        value,
        {
            "schema",
            "check",
            "threshold",
            "runs",
            "dataset_sha256",
            "rows",
            "instruments",
        },
    )
    if protocol["schema"] not in (
        PROTOCOL_SCHEMA,
        EXACT_PROTOCOL_SCHEMA,
        PROMPTFOO_GOLDEN_SCHEMA,
    ):
        raise ArtifactError("unsupported_paired_calibration_protocol")
    check = protocol["check"]
    if check not in ("golden", "stability", "labels"):
        raise ArtifactError("unsupported_paired_calibration_check")
    if protocol["schema"] == PROMPTFOO_GOLDEN_SCHEMA and check != "golden":
        raise ArtifactError("unsupported_paired_calibration_check")
    if protocol["schema"] == EXACT_PROTOCOL_SCHEMA and check == "golden":
        raise ArtifactError("unsupported_paired_calibration_check")
    slots = protocol["runs"]
    if not isinstance(slots, list) or not 1 <= len(slots) <= 32:
        raise ArtifactError("invalid_paired_calibration_run_slots")
    runs = [
        {
            side: _identity(identifier, _ID)
            for side, identifier in _exact(pair, set(_SIDES)).items()
        }
        for pair in slots
    ]
    if len({identifier for pair in runs for identifier in pair.values()}) != 2 * len(
        runs
    ):
        raise ArtifactError("reused_paired_calibration_run")
    _identity(protocol["dataset_sha256"], _PIN)
    instruments = {
        side: _identity(digest, _PIN)
        for side, digest in _exact(protocol["instruments"], set(_SIDES)).items()
    }
    if check == "golden" and instruments["baseline"] != instruments["candidate"]:
        raise ArtifactError("golden_calibration_judge_changed")
    rows = protocol["rows"]
    if not isinstance(rows, dict) or not 1 <= len(rows) <= 2048:
        raise ArtifactError("invalid_paired_calibration_manifest")
    manifest = {
        _identity(row, _ID): _identity(digest, _PIN) for row, digest in rows.items()
    }
    sealed = {
        **protocol,
        "threshold": _score(protocol["threshold"]),
        "rows": manifest,
        "instruments": instruments,
        "runs": runs,
    }
    return {"protocol": sealed, "fingerprint": _digest(sealed)}


def prepare_pair_protocol_from_previews(value: Any) -> dict[str, Any]:
    """Seal planned runs from score-free, owner-authorized source previews."""
    keys = {"check", "threshold", "pairs"}
    if isinstance(value, dict) and "protocol_schema" in value:
        keys.add("protocol_schema")
    request = _exact(value, keys)
    check = request["check"]
    if check not in ("stability", "labels", "golden"):
        raise ArtifactError("preview_requires_matching_evidence")
    default_schema = PROMPTFOO_GOLDEN_SCHEMA if check == "golden" else PROTOCOL_SCHEMA
    schema = request.get("protocol_schema", default_schema)
    if schema not in (default_schema, EXACT_PROTOCOL_SCHEMA):
        raise ArtifactError("unsupported_paired_calibration_protocol")
    fields = {"id", "dataset_sha256", "rows", "instrument_sha256"}
    if check == "golden":
        fields.add("golden_view")
    pairs = request["pairs"]
    if not isinstance(pairs, list) or not 1 <= len(pairs) <= 32:
        raise ArtifactError("invalid_paired_calibration_run_slots")
    cohort: dict[str, Any] = {}
    runs = []
    for raw in pairs:
        pair = _exact(raw, set(_SIDES))
        baseline, candidate = (_exact(pair[side], fields) for side in _SIDES)
        if check == "golden" and (
            baseline["golden_view"] != "baseline"
            or candidate["golden_view"] != "candidate"
        ):
            raise ArtifactError("paired_calibration_golden_view_changed")
        if (
            baseline["dataset_sha256"] != candidate["dataset_sha256"]
            or baseline["rows"] != candidate["rows"]
        ):
            raise ArtifactError("paired_calibration_preview_cohort_changed")
        current = {
            "dataset_sha256": baseline["dataset_sha256"],
            "rows": baseline["rows"],
            "instruments": {
                "baseline": baseline["instrument_sha256"],
                "candidate": candidate["instrument_sha256"],
            },
        }
        if cohort and current != cohort:
            raise ArtifactError("paired_calibration_preview_repetition_changed")
        cohort = current
        runs.append({"baseline": baseline["id"], "candidate": candidate["id"]})
    return prepare_pair_protocol(
        {
            "schema": schema,
            "check": check,
            "threshold": request["threshold"],
            "runs": runs,
            **cohort,
        }
    )


def _run(
    value: Any, protocol: dict[str, Any], side: str, run_id: str, seen_sources: set[str]
) -> dict[str, Any]:
    fields = {"id", "source_sha256", "instrument_sha256", "rows"}
    if protocol["schema"] == PROMPTFOO_GOLDEN_SCHEMA:
        fields.add("golden_view")
    run = _exact(value, fields)
    if "golden_view" in run and run["golden_view"] != side:
        raise ArtifactError("paired_calibration_golden_view_changed")
    source = _identity(run["source_sha256"], _PIN)
    if run["id"] != run_id:
        raise ArtifactError("paired_calibration_run_not_reserved")
    if source in seen_sources:
        raise ArtifactError("reused_paired_calibration_run")
    if run["instrument_sha256"] != protocol["instruments"][side]:
        raise ArtifactError("paired_calibration_instrument_changed")
    rows = _exact(run["rows"], set(protocol["rows"]))
    accepted = {}
    for row_id, observation in rows.items():
        row = _exact(observation, {"evidence_sha256", "value"})
        if row["evidence_sha256"] != protocol["rows"][row_id]:
            raise ArtifactError("paired_calibration_evidence_changed")
        measurement = row["value"]
        if protocol["check"] == "labels":
            if measurement not in ("pass", "fail"):
                raise ArtifactError("invalid_paired_calibration_label")
        else:
            measurement = _score(measurement)
        accepted[row_id] = {**row, "value": measurement}
    seen_sources.add(source)
    return {**run, "rows": accepted}


def _compare(protocol: dict[str, Any], pair: dict[str, Any]) -> dict[str, Any]:
    baseline, candidate = (
        {row_id: item["value"] for row_id, item in pair[side]["rows"].items()}
        for side in _SIDES
    )
    threshold = protocol["threshold"]
    exact_threshold = protocol["schema"] == EXACT_PROTOCOL_SCHEMA
    if protocol["check"] == "golden":
        return compare_golden_calibration_paired(
            input_only_rows=baseline, with_golden_rows=candidate, tolerance=threshold
        )
    if protocol["check"] == "stability":
        return judge_stability_decision(
            baseline_rows=baseline,
            candidate_rows=candidate,
            tolerance_pct=threshold,
            exact_threshold=exact_threshold,
        )
    return label_agreement_decision(
        baseline_labels=baseline,
        candidate_labels=candidate,
        minimum_agreement_pct=threshold,
        exact_threshold=exact_threshold,
    )


def execute_pair_protocol(value: Any) -> dict[str, Any]:
    """Apply the frozen check to every reserved pair and retain their decisions."""
    request = _exact(value, {"protocol", "protocol_fingerprint", "pairs"})
    sealed = prepare_pair_protocol(request["protocol"])
    protocol = sealed["protocol"]
    if request["protocol_fingerprint"] != sealed["fingerprint"]:
        raise ArtifactError("paired_calibration_protocol_changed")
    pairs = request["pairs"]
    if not isinstance(pairs, list) or len(pairs) != len(protocol["runs"]):
        raise ArtifactError("paired_calibration_pairs_do_not_match_protocol")
    seen_sources: set[str] = set()
    accepted = [
        {
            side: _run(pair[side], protocol, side, reserved[side], seen_sources)
            for side in _SIDES
        }
        for pair, reserved in zip(
            (_exact(item, set(_SIDES)) for item in pairs), protocol["runs"], strict=True
        )
    ]
    run_input = {
        "protocol": protocol,
        "protocol_fingerprint": sealed["fingerprint"],
        "pairs": accepted,
    }
    if len(encode_artifact(run_input)) > PLAN_BYTES:
        raise ArtifactError("paired_calibration_input_too_large")
    reports = [_compare(protocol, pair) for pair in accepted]
    decisions = {report["final_decision"] for report in reports}
    decision = (
        "fail"
        if "hard_fail" in decisions
        else "pass"
        if decisions == {"pass"}
        else "inconclusive"
    )
    record = {
        "schema": RECORD_SCHEMA,
        "input": run_input,
        "reports": reports,
        "decision": decision,
    }
    return {**record, "fingerprint": _digest(record)}


def verify_pair_record(value: Any) -> dict[str, Any]:
    request = _exact(value, {"record", "fingerprint"})
    record = _exact(
        request["record"], {"schema", "input", "reports", "decision", "fingerprint"}
    )
    if record["schema"] != RECORD_SCHEMA:
        raise ArtifactError("unsupported_paired_calibration_record")
    if _identity(request["fingerprint"], _PIN) != record["fingerprint"]:
        raise ArtifactError("paired_calibration_record_pin_mismatch")
    replayed = execute_pair_protocol(record["input"])
    if encode_artifact(replayed) != encode_artifact(record):
        raise ArtifactError("paired_calibration_replay_mismatch")
    return {
        "verified": True,
        "fingerprint": replayed["fingerprint"],
        "decision": replayed["decision"],
    }


def prepare_pair_suite(value: Any) -> dict[str, Any]:
    """Pin the complete set of calibration checks required by this suite."""
    schema = value.get("schema") if isinstance(value, dict) else None
    if schema not in (SUITE_PLAN_SCHEMA, MIXED_SUITE_PLAN_SCHEMA):
        raise ArtifactError("unsupported_paired_calibration_suite_plan")
    keys = "protocols" if schema == SUITE_PLAN_SCHEMA else "checks"
    plan = _exact(value, {"schema", "target", keys})
    required = plan[keys]
    if not isinstance(required, dict) or not 1 <= len(required) <= 128:
        raise ArtifactError("invalid_paired_calibration_suite_protocols")
    checks = {}
    fingerprints = set()
    for evaluator, requirement in required.items():
        evaluator = _identity(evaluator, _ID)
        if schema == SUITE_PLAN_SCHEMA:
            fingerprint = _identity(requirement, _PIN)
            checks[evaluator] = fingerprint
        else:
            check = _exact(requirement, {"kind", "plan_fingerprint"})
            if check["kind"] not in (
                "paired",
                "heldout",
                "pairwise-qualification",
                JUDGE_SCORE_CHECK,
            ):
                raise ArtifactError("unsupported_calibration_suite_check")
            fingerprint = _identity(check["plan_fingerprint"], _PIN)
            checks[evaluator] = {
                "kind": check["kind"],
                "plan_fingerprint": fingerprint,
            }
        fingerprints.add(fingerprint)
    if len(fingerprints) != len(checks):
        raise ArtifactError("duplicate_paired_calibration_suite_protocol")
    sealed = {
        "schema": schema,
        "target": _identity(plan["target"], _ID),
        keys: checks,
    }
    return {"plan": sealed, "fingerprint": _digest(sealed)}


def _replay_pairwise_qualification(
    source: Any, expected: str
) -> tuple[dict[str, Any], CalibrationCohortExclusions]:
    if isinstance(source, dict) and "projection" in source:
        fields = {
            "projection",
            "expected_projection_fingerprint",
            "receipts",
            "human_reviews",
        }
        submission = _exact(source, fields | {"record", "fingerprint"})
        if submission["expected_projection_fingerprint"] != expected:
            raise ArtifactError("calibration_suite_pairwise_plan_pin_mismatch")
        replayed = replay_pairwise_release({key: submission[key] for key in fields})
        projection = submission["projection"]
        return _pairwise_result(replayed, submission), CalibrationCohortExclusions(
            frozenset(item["row_id"] for item in projection["human"]["items"]),
            frozenset(projection["sources"]),
        )
    submission = _exact(
        source, {"record", "fingerprint", "input", "human_review_request"}
    )
    request = _exact(
        submission["input"], {"plan", "expected_qualification_fingerprint", "study"}
    )
    if request["expected_qualification_fingerprint"] != expected:
        raise ArtifactError("calibration_suite_pairwise_plan_pin_mismatch")
    replayed = qualify_pairwise_judge(request)
    result = _pairwise_result(replayed, submission)
    original_review = submission["human_review_request"]
    human = prepare_human_review(original_review)
    if human["fingerprint"] != request["study"]["expected_human_plan_fingerprint"]:
        raise ArtifactError("calibration_suite_pairwise_review_source_mismatch")
    source_fingerprints = set(human["sources"])
    if original_review["schema"] == CAPTURE_REQUEST_SCHEMA:
        for arm in original_review["sources"]:
            source_fingerprints.update(
                (arm["capture"]["result_sha256"], arm["capture"]["fixture_sha256"])
            )
    return (
        result,
        CalibrationCohortExclusions(
            frozenset(item["row_id"] for item in human["items"]),
            frozenset(source_fingerprints),
        ),
    )


def _pairwise_result(
    replayed: dict[str, Any], submission: dict[str, Any]
) -> dict[str, str]:
    if replayed["fingerprint"] != _identity(
        submission["fingerprint"], _PIN
    ) or encode_artifact(replayed) != encode_artifact(submission["record"]):
        raise ArtifactError("calibration_suite_pairwise_report_mismatch")
    decision = {
        "qualified": "pass",
        "not_qualified": "fail",
        "inconclusive": "inconclusive",
    }[replayed["decision"]]
    return {"fingerprint": replayed["fingerprint"], "decision": decision}


def _replay_suite_check(
    source: Any, kind: str, expected: str, *, for_release: bool
) -> tuple[dict[str, Any], CalibrationCohortExclusions]:
    if kind == "pairwise-qualification":
        return _replay_pairwise_qualification(source, expected)
    if kind == JUDGE_SCORE_CHECK:
        if isinstance(source, dict) and "projection" in source:
            from .judge_repeatability_projection import (
                replay_projected_repeatability_suite_check,
            )

            return replay_projected_repeatability_suite_check(
                source, expected, for_release=for_release
            )
        from .judge_score_sources import replay_judge_score_suite_check

        return replay_judge_score_suite_check(source, expected, for_release=for_release)

    if kind == "heldout":
        submission = _exact(source, {"record", "fingerprint"})
        record = submission["record"]
        if not isinstance(record, dict) or record.get("schema") not in (
            QUALIFICATION_SCHEMA,
            SOURCE_QUALIFICATION_SCHEMA,
        ):
            raise ArtifactError("calibration_suite_requires_holdout_qualification")
        if record.get("fit_fingerprint") != expected:
            raise ArtifactError("calibration_suite_fit_pin_mismatch")
        verified = verify_judge_calibration(record)
        if verified["fingerprint"] != _identity(submission["fingerprint"], _PIN):
            raise ArtifactError("calibration_suite_holdout_record_pin_mismatch")
    else:
        verified = verify_pair_record(source)
        if source["record"]["input"]["protocol_fingerprint"] != expected:
            raise ArtifactError("paired_calibration_suite_protocol_mismatch")
    return verified, _suite_check_cohort(source["record"], kind)


def _suite_check_cohort(
    record: dict[str, Any], kind: str
) -> CalibrationCohortExclusions:
    evidence_fingerprints = frozenset()
    if kind == "heldout":
        rows = record["fit"]["plan"]["calibration_rows"] + record["holdout_rows"]
        case_ids = {row["id"] for row in rows}
        source_fingerprints = {
            row["source_sha256"] for row in rows if "source_sha256" in row
        }
        source_fingerprints.update(
            row["prediction"]["request_id"]
            for row in rows
            if row["prediction"] is not None
            and _PIN.fullmatch(row["prediction"]["request_id"])
        )
        evidence_fingerprints = frozenset(row["evidence_sha256"] for row in rows)
    else:
        source = record["input"]
        case_ids = source["protocol"]["rows"].keys()
        source_fingerprints = {
            run["source_sha256"] for pair in source["pairs"] for run in pair.values()
        }
    return CalibrationCohortExclusions(
        frozenset(case_ids), frozenset(source_fingerprints), evidence_fingerprints
    )


def _check_release_overlap(
    record: dict[str, Any], kind: str, excluded: CalibrationCohortExclusions
) -> None:
    excluded.require_disjoint(_suite_check_cohort(record, kind))


def check_pair_suite(
    value: Any,
    *,
    for_release: bool = False,
    excluded: CalibrationCohortExclusions | None = None,
    observe_cohort: Callable[[str, CalibrationCohortExclusions], None] | None = None,
    allow_full_pairwise: bool = True,
) -> dict[str, Any]:
    """Replay independently pinned results and require every calibration to pass."""
    request = _exact(value, {"plan", "plan_fingerprint", "results"})
    sealed = prepare_pair_suite(request["plan"])
    if sealed["fingerprint"] != request["plan_fingerprint"]:
        raise ArtifactError("paired_calibration_suite_plan_changed")
    plan = sealed["plan"]
    mixed = plan["schema"] == MIXED_SUITE_PLAN_SCHEMA
    required = plan["checks"] if mixed else plan["protocols"]
    results = request["results"]
    if not isinstance(results, dict) or results.keys() - required.keys():
        raise ArtifactError("unexpected_paired_calibration_suite_result")
    if len(encode_artifact(request)) > RECORD_BYTES:
        raise ArtifactError("paired_calibration_suite_input_too_large")
    evaluators = {}
    for name, source in results.items():
        requirement = required[name]
        kind, fingerprint = (
            (requirement["kind"], requirement["plan_fingerprint"])
            if mixed
            else ("paired", requirement)
        )
        if (
            kind == "pairwise-qualification"
            and not allow_full_pairwise
            and (not isinstance(source, dict) or "projection" not in source)
        ):
            raise ArtifactError("private_release_requires_pairwise_projection")
        verified, cohort = _replay_suite_check(
            source, kind, fingerprint, for_release=for_release
        )
        if excluded is not None:
            excluded.require_disjoint(cohort)
        if observe_cohort is not None:
            observe_cohort(name, cohort)
        evaluators[name] = {
            **(requirement if mixed else {"protocol_fingerprint": fingerprint}),
            "record_fingerprint": verified["fingerprint"],
            "decision": verified["decision"],
        }
    missing = sorted(required.keys() - results.keys())
    decisions = {item["decision"] for item in evaluators.values()}
    decision = (
        "fail"
        if "fail" in decisions
        else "pass"
        if not missing and decisions == {"pass"}
        else "inconclusive"
    )
    report = {
        "schema": MIXED_SUITE_REPORT_SCHEMA if mixed else SUITE_REPORT_SCHEMA,
        "target": plan["target"],
        "plan_fingerprint": sealed["fingerprint"],
        "checks" if mixed else "evaluators": evaluators,
        "missing": missing,
        "decision": decision,
    }
    return {**report, "fingerprint": _digest(report)}
