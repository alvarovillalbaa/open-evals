"""Fit a judge threshold from human references and verify it on held-out cases."""

from __future__ import annotations

import re
from copy import deepcopy
from dataclasses import dataclass
from decimal import Decimal
from fractions import Fraction
from hashlib import sha256
from typing import Any

from .. import __version__
from ..artifacts import (
    PLAN_BYTES,
    RECORD_BYTES,
    ArtifactError,
    encode_artifact,
    validate_json,
)
from .consensus import HumanJudgment, consensus

PLAN_SCHEMA = "open-evals-judge-calibration-plan-v1"
FIT_SCHEMA = "open-evals-judge-calibration-fit-v1"
QUALIFICATION_SCHEMA = "open-evals-judge-calibration-qualification-v1"
SOURCE_PLAN_SCHEMA = "open-evals-judge-calibration-plan-v2"
SOURCE_FIT_SCHEMA = "open-evals-judge-calibration-fit-v2"
SOURCE_QUALIFICATION_SCHEMA = "open-evals-judge-calibration-qualification-v2"
REFERENCE_COHORT_PLAN_SCHEMA = "open-evals-reference-cohort-plan-v1"
REFERENCE_COHORT_REPORT_SCHEMA = "open-evals-reference-cohort-report-v1"
REFERENCE_REVIEW_PACKET_SCHEMA = "open-evals-reference-review-packet-v1"
REFERENCE_REVIEW_SUBMISSION_SCHEMA = "open-evals-reference-review-submission-v1"
REFERENCE_REVIEW_ASSIGNMENT_SCHEMA = "open-evals-reference-review-assignments-v1"
REFERENCE_COHORT_VERIFY_BYTES = 2 * RECORD_BYTES
REFERENCE_COHORT_CALIBRATION_BYTES = 3 * RECORD_BYTES
SYSTEM_CASE_SCHEMA = "open-evals-system-calibration-case-v1"
PROMPTFOO_CASE_SCHEMA = "open-evals-promptfoo-calibration-case-v1"
SCENARIO_CASE_SCHEMA = "open-evals-scenario-calibration-case-v1"
GYM_CASE_SCHEMA = "open-evals-gym-calibration-case-v1"
ARCHIVE_CASE_SCHEMA = "open-evals-archive-calibration-case-v1"
JUDGE_SCORE_CASE_SCHEMA = "open-evals-judge-score-calibration-case-v1"
_CASE_SCHEMAS = (
    SYSTEM_CASE_SCHEMA,
    PROMPTFOO_CASE_SCHEMA,
    SCENARIO_CASE_SCHEMA,
    GYM_CASE_SCHEMA,
    ARCHIVE_CASE_SCHEMA,
    JUDGE_SCORE_CASE_SCHEMA,
)
_SHA = re.compile(r"[0-9a-f]{64}")
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}")
_MANIFEST_FIELDS = {"id", "group", "evidence_sha256"}
_SOURCE_MANIFEST_FIELDS = _MANIFEST_FIELDS | {"source_sha256"}
_INSTRUMENT_FIELDS = {"provider", "model", "prompt_sha256"}
_MAX_ROWS = 1024


@dataclass(frozen=True)
class Observation:
    id: str
    reference: bool | None
    score: float | None
    reference_source: dict[str, Any] | None


def _exact(value: Any, names: set[str]) -> dict[str, Any]:
    if not isinstance(value, dict) or value.keys() != names:
        raise ArtifactError("invalid_calibration_fields")
    return value


def _identifier(value: Any) -> str:
    if not isinstance(value, str) or not _ID.fullmatch(value):
        raise ArtifactError("invalid_calibration_identity")
    return value


def _pin(value: Any) -> str:
    if not isinstance(value, str) or not _SHA.fullmatch(value):
        raise ArtifactError("invalid_calibration_fingerprint")
    return value


def _proportion(value: Any) -> float:
    if type(value) not in (int, float) or not 0 <= value <= 1:
        raise ArtifactError("invalid_calibration_proportion")
    return float(value)


def _read_policy(value: Any) -> dict[str, Any]:
    rate_fields = (
        "maximum_false_positive_rate",
        "maximum_false_negative_rate",
        "minimum_class_coverage",
        "minimum_reference_coverage",
        "agreement_tolerance",
    )
    policy = _exact(value, {*rate_fields, "thresholds", "minimum_labels_per_class"})
    thresholds = policy["thresholds"]
    minimum = policy["minimum_labels_per_class"]
    if not isinstance(thresholds, list) or not 1 <= len(thresholds) <= 64:
        raise ArtifactError("invalid_calibration_threshold_grid")
    grid = sorted(_proportion(value) for value in thresholds)
    if len(set(grid)) != len(grid):
        raise ArtifactError("duplicate_calibration_threshold")
    if type(minimum) is not int or not 1 <= minimum <= _MAX_ROWS // 2:
        raise ArtifactError("invalid_calibration_minimum")
    return {key: _proportion(policy[key]) for key in rate_fields} | {
        "minimum_labels_per_class": minimum,
        "thresholds": grid,
    }


def _bounded(value: Any, maximum: int) -> bytes:
    try:
        validate_json(value)
        encoded = encode_artifact(value)
    except UnicodeError as exc:
        raise ArtifactError("invalid_calibration_text") from exc
    if len(encoded) > maximum:
        raise ArtifactError("calibration_artifact_too_large")
    return encoded


def _fingerprint(value: Any) -> str:
    return sha256(encode_artifact(value)).hexdigest()


def _rows(
    value: Any, manifest_fields: set[str], *, with_labels: bool
) -> list[dict[str, Any]]:
    if not isinstance(value, list) or not 1 <= len(value) <= _MAX_ROWS:
        raise ArtifactError("invalid_calibration_cohort_size")
    fields = manifest_fields | ({"prediction", "reviews"} if with_labels else set())
    if with_labels and "source_sha256" in manifest_fields:
        fields = fields | {"instrument"}
    rows = [_exact(row, fields) for row in value]
    for row in rows:
        _identifier(row["id"])
        _identifier(row["group"])
        _pin(row["evidence_sha256"])
        if "source_sha256" in manifest_fields:
            _pin(row["source_sha256"])
    for key in manifest_fields - {"group"}:
        if len({row[key] for row in rows}) != len(rows):
            raise ArtifactError("duplicate_calibration_case")
    return sorted(rows, key=lambda row: row["id"])


def _read_instrument(value: Any) -> dict[str, str]:
    instrument = _exact(value, _INSTRUMENT_FIELDS)
    return {
        "provider": _identifier(instrument["provider"]),
        "model": _identifier(instrument["model"]),
        "prompt_sha256": _pin(instrument["prompt_sha256"]),
    }


def _read_review_receipts(
    row: dict[str, Any],
    used_judgments: set[str],
    *,
    allowed_labels: tuple[str, ...] = ("pass", "fail", "input_missing"),
) -> list[HumanJudgment]:
    reviews = row["reviews"]
    if not isinstance(reviews, list) or len(reviews) > 3:
        raise ArtifactError("invalid_calibration_reviews")
    judgments = []
    reviewers = set()
    roles = {"primary": 0, "adjudication": 0}
    for entry in reviews:
        review = _exact(
            entry,
            {
                "id",
                "reviewer",
                "role",
                "label",
                "score",
                "critical_failure",
                "evidence_sha256",
            },
        )
        receipt_id = _identifier(review["id"])
        reviewer = _identifier(review["reviewer"])
        role, label, critical = (
            review["role"],
            review["label"],
            review["critical_failure"],
        )
        if (
            receipt_id in used_judgments
            or reviewer in reviewers
            or role not in ("primary", "adjudication")
            or label not in allowed_labels
            or type(critical) is not bool
            or review["evidence_sha256"] != row["evidence_sha256"]
        ):
            raise ArtifactError("invalid_calibration_review_receipt")
        roles[role] += 1
        if roles[role] > (2 if role == "primary" else 1):
            raise ArtifactError("invalid_calibration_review_roles")
        _proportion(review["score"])
        used_judgments.add(receipt_id)
        reviewers.add(reviewer)
        judgments.append(
            HumanJudgment(
                receipt_id, role, label, Decimal(str(review["score"])), critical
            )
        )
    if roles["adjudication"] and roles["primary"] != 2:
        raise ArtifactError("invalid_calibration_review_roles")
    return judgments


def _read_reference(row: dict[str, Any], tolerance: float, used_judgments: set[str]):
    return consensus(
        sorted(_read_review_receipts(row, used_judgments), key=lambda item: item.pk),
        Decimal(str(tolerance)),
    )


def _reference_resolution(resolved: dict[str, Any] | None) -> dict[str, Any] | None:
    if resolved is None:
        return None
    return {
        **resolved,
        "normalized_score": float(resolved["normalized_score"]),
        "agreement_score": float(resolved["agreement_score"]),
    }


def resolve_review_reference(value: Any) -> dict[str, Any]:
    _bounded(value, PLAN_BYTES)
    request = _exact(value, {"id", "evidence_sha256", "agreement_tolerance", "reviews"})
    case_id = _identifier(request["id"])
    evidence_pin = _pin(request["evidence_sha256"])
    tolerance = _proportion(request["agreement_tolerance"])
    resolved = _read_reference(request, tolerance, set())
    return {
        "schema": "open-evals-calibration-reference-v1",
        "id": case_id,
        "evidence_sha256": evidence_pin,
        "agreement_tolerance": tolerance,
        "resolution": _reference_resolution(resolved),
    }


def prepare_reference_cohort(value: Any) -> dict[str, Any]:
    """Freeze a set of blinded cases and its review agreement policy."""
    _bounded(value, PLAN_BYTES)
    request = _exact(value, {"schema", "cohort_id", "agreement_tolerance", "rows"})
    if request["schema"] != REFERENCE_COHORT_PLAN_SCHEMA:
        raise ArtifactError("unsupported_reference_cohort_plan")
    rows = request["rows"]
    if not isinstance(rows, list):
        raise ArtifactError("invalid_calibration_cohort_size")
    fields = (
        _SOURCE_MANIFEST_FIELDS
        if any(isinstance(row, dict) and "source_sha256" in row for row in rows)
        else _MANIFEST_FIELDS
    )
    plan = {
        "schema": REFERENCE_COHORT_PLAN_SCHEMA,
        "cohort_id": _identifier(request["cohort_id"]),
        "agreement_tolerance": _proportion(request["agreement_tolerance"]),
        "rows": [row.copy() for row in _rows(rows, fields, with_labels=False)],
    }
    return {"plan": plan, "plan_fingerprint": _fingerprint(plan)}


def _pinned_reference_cohort(plan: Any, fingerprint: Any) -> dict[str, Any]:
    sealed = prepare_reference_cohort(plan)
    if sealed["plan_fingerprint"] != _pin(fingerprint):
        raise ArtifactError("reference_cohort_plan_pin_mismatch")
    return sealed["plan"]


def collect_reference_cohort(value: Any) -> dict[str, Any]:
    """Resolve the approved cohort from original, evidence-bound reviews."""
    _bounded(value, RECORD_BYTES)
    request = _exact(value, {"plan", "plan_fingerprint", "reviews"})
    plan = _pinned_reference_cohort(request["plan"], request["plan_fingerprint"])
    reviews = request["reviews"]
    if not isinstance(reviews, dict) or reviews.keys() - {
        row["id"] for row in plan["rows"]
    }:
        raise ArtifactError("unexpected_reference_cohort_reviews")

    counts = {"pass": 0, "fail": 0, "input_missing": 0, "unresolved": 0}
    used_judgments: set[str] = set()
    references = []
    for case in plan["rows"]:
        source = reviews.get(case["id"], [])
        resolution = _reference_resolution(
            _read_reference(
                {**case, "reviews": source}, plan["agreement_tolerance"], used_judgments
            )
        )
        label = _reference_label(resolution)
        counts[label if label is not None else "unresolved"] += 1
        references.append(
            {
                **case,
                "reviews_sha256": _fingerprint(
                    sorted(source, key=lambda receipt: receipt["id"])
                ),
                "label": label,
                "resolution": resolution,
            }
        )

    return _seal(
        {
            "schema": REFERENCE_COHORT_REPORT_SCHEMA,
            "cohort_id": plan["cohort_id"],
            "plan_fingerprint": request["plan_fingerprint"],
            "counts": counts,
            "references": references,
            "decision": "inconclusive"
            if counts["input_missing"] or counts["unresolved"]
            else "pass",
        }
    )


def verify_reference_cohort(value: Any) -> dict[str, Any]:
    """Replay a cohort report against the separately retained plan and report pins."""
    _bounded(value, REFERENCE_COHORT_VERIFY_BYTES)
    request = _exact(value, {"input", "report", "expected_report_fingerprint"})
    report = request["report"]
    if not isinstance(report, dict) or report.get("fingerprint") != _pin(
        request["expected_report_fingerprint"]
    ):
        raise ArtifactError("reference_cohort_report_pin_mismatch")
    replayed = collect_reference_cohort(request["input"])
    if encode_artifact(report) != encode_artifact(replayed):
        raise ArtifactError("reference_cohort_replay_mismatch")
    return {
        "verified": True,
        "fingerprint": replayed["fingerprint"],
        "decision": replayed["decision"],
    }


def _reference_label(resolution: dict[str, Any] | None) -> str | None:
    """Use the same binary label and critical-failure rule for all calibration."""
    if resolution is None:
        return None
    outcome = resolution["outcome_key"]
    return "fail" if outcome == "pass" and resolution["critical_failure"] else outcome


def _observations(
    rows: list[dict[str, Any]],
    instrument: dict[str, str],
    tolerance: float,
    used_responses: set[str],
    used_judgments: set[str],
    *,
    allow_missing: bool,
) -> list[Observation]:
    observations = []
    for row in rows:
        if allow_missing and _read_instrument(row["instrument"]) != instrument:
            raise ArtifactError("invalid_calibration_judge_instrument")
        score = None
        if row["prediction"] is not None or not allow_missing:
            prediction = _exact(
                row["prediction"],
                _INSTRUMENT_FIELDS | {"request_id", "score", "evidence_sha256"},
            )
            receipt = _identifier(prediction["request_id"])
            if (
                receipt in used_responses
                or prediction["evidence_sha256"] != row["evidence_sha256"]
                or any(prediction[key] != instrument[key] for key in _INSTRUMENT_FIELDS)
            ):
                raise ArtifactError("invalid_calibration_judge_receipt")
            used_responses.add(receipt)
            if prediction["score"] is not None:
                score = _proportion(prediction["score"])
        resolved = _read_reference(row, tolerance, used_judgments)
        label = _reference_label(resolved)
        reference = label == "pass" if label in ("pass", "fail") else None
        observations.append(
            Observation(row["id"], reference, score, _reference_resolution(resolved))
        )
    return observations


def _class_rates(
    counts: dict[str, int], policy: dict[str, Any]
) -> tuple[dict[str, Any], list[str]]:
    reasons = []
    rates: dict[str, Any] = {}
    for label, accepted, rejected, error in (
        ("positive", "tp", "fn", "fn"),
        ("negative", "fp", "tn", "fp"),
    ):
        answered = counts[accepted] + counts[rejected]
        total = answered + counts[label + "_abstentions"]
        coverage = answered / total if total else None
        if answered < policy["minimum_labels_per_class"]:
            reasons.append("insufficient_" + label + "_predictions")
        if coverage is None or coverage < policy["minimum_class_coverage"]:
            reasons.append("insufficient_" + label + "_coverage")
        rates[label + "_coverage"] = coverage
        rates["false_negative_rate" if error == "fn" else "false_positive_rate"] = (
            counts[error] / answered if answered else None
        )
    return rates, reasons


def _threshold_report(
    rows: list[Observation], threshold: float, policy: dict[str, Any]
) -> dict[str, Any]:
    counts = dict.fromkeys(
        (
            "tp",
            "fp",
            "tn",
            "fn",
            "negative_abstentions",
            "positive_abstentions",
            "unresolved",
        ),
        0,
    )
    for row in rows:
        if row.reference is None:
            counts["unresolved"] += 1
        elif row.score is None:
            counts[
                "positive_abstentions" if row.reference else "negative_abstentions"
            ] += 1
        else:
            predicted = row.score >= threshold
            counts[
                ("tp" if predicted else "fn")
                if row.reference
                else ("fp" if predicted else "tn")
            ] += 1
    rates, insufficient = _class_rates(counts, policy)
    reference_coverage = (len(rows) - counts["unresolved"]) / len(rows)
    if reference_coverage < policy["minimum_reference_coverage"]:
        insufficient.append("insufficient_reference_coverage")
    failures = [
        field + "_exceeded"
        for field in ("false_positive_rate", "false_negative_rate")
        if rates[field] is not None and rates[field] > policy["maximum_" + field]
    ]
    return {
        "threshold": threshold,
        "counts": counts,
        "rates": {"reference_coverage": reference_coverage, **rates},
        "decision": "inconclusive" if insufficient else "fail" if failures else "pass",
        "reasons": insufficient + failures,
    }


def _references(rows: list[Observation]) -> list[dict[str, Any]]:
    return [
        {"id": row.id, "reference": row.reference, "resolution": row.reference_source}
        for row in rows
    ]


def _seal(body: dict[str, Any]) -> dict[str, Any]:
    report = {**body, "fingerprint": _fingerprint(body)}
    _bounded(report, RECORD_BYTES)
    return report


def project_blind_review(value: Any) -> dict[str, Any]:
    _bounded(value, PLAN_BYTES)
    case = _exact(value, {"id", "evidence"})
    case_id = _identifier(case["id"])
    evidence = _exact(case["evidence"], {"input", "output", "rubric"})
    if not isinstance(evidence["rubric"], str) or not evidence["rubric"].strip():
        raise ArtifactError("invalid_calibration_review_rubric")
    return {
        "schema": "open-evals-calibration-review-view-v1",
        "id": case_id,
        "evidence_sha256": _fingerprint(evidence),
        "evidence": deepcopy(evidence),
    }


def _read_source_case(value: Any) -> tuple[dict[str, Any], dict[str, Any]]:
    _bounded(value, PLAN_BYTES)
    case = _exact(
        value,
        {
            "schema",
            "id",
            "group",
            "source_sha256",
            "instrument",
            "evidence",
            "observation",
        },
    )
    if case["schema"] not in _CASE_SCHEMAS:
        raise ArtifactError("unsupported_system_calibration_case")
    _identifier(case["group"])
    _pin(case["source_sha256"])
    _read_instrument(case["instrument"])
    if case["observation"] is not None:
        observation = _exact(case["observation"], {"request_id", "score"})
        _identifier(observation["request_id"])
        if observation["score"] is not None:
            _proportion(observation["score"])
    return case, project_blind_review({"id": case["id"], "evidence": case["evidence"]})


def prepare_blind_review(value: Any) -> dict[str, Any]:
    if isinstance(value, dict) and value.get("schema") in _CASE_SCHEMAS:
        return _read_source_case(value)[1]
    return project_blind_review(value)


def prepare_reference_review_packet(value: Any) -> dict[str, Any]:
    """Seal a reviewer-visible subset of an approved reference cohort."""
    _bounded(value, RECORD_BYTES)
    request = _exact(value, {"plan", "plan_fingerprint", "cases"})
    plan = _pinned_reference_cohort(request["plan"], request["plan_fingerprint"])
    rows = {row["id"]: row for row in plan["rows"]}
    cases = request["cases"]
    if not isinstance(cases, list) or not 1 <= len(cases) <= len(rows):
        raise ArtifactError("invalid_reference_review_packet_size")
    views = {}
    for case in cases:
        view = prepare_blind_review(case)
        case_id = view["id"]
        row = rows.get(case_id)
        if row is None or row["evidence_sha256"] != view["evidence_sha256"]:
            raise ArtifactError("reference_review_packet_case_mismatch")
        if case.get("schema") in _CASE_SCHEMAS and (
            case["group"] != row["group"]
            or (
                "source_sha256" in row and case["source_sha256"] != row["source_sha256"]
            )
        ):
            raise ArtifactError("reference_review_packet_source_mismatch")
        if case_id in views:
            raise ArtifactError("duplicate_reference_review_packet_case")
        views[case_id] = view

    return _seal(
        {
            "schema": REFERENCE_REVIEW_PACKET_SCHEMA,
            "cohort_id": plan["cohort_id"],
            "plan_fingerprint": request["plan_fingerprint"],
            "views": [views[case_id] for case_id in sorted(views)],
        }
    )


def verify_reference_review_packet(value: Any) -> dict[str, Any]:
    """Verify packet bytes and rebind each view to the independently pinned cohort."""
    _bounded(value, REFERENCE_COHORT_VERIFY_BYTES)
    request = _exact(
        value, {"plan", "plan_fingerprint", "packet", "expected_packet_fingerprint"}
    )
    packet = request["packet"]
    if not isinstance(packet, dict) or packet.get("fingerprint") != _pin(
        request["expected_packet_fingerprint"]
    ):
        raise ArtifactError("reference_review_packet_pin_mismatch")
    views = packet.get("views")
    if not isinstance(views, list):
        raise ArtifactError("invalid_reference_review_packet_size")
    cases = []
    for view in views:
        item = _exact(view, {"schema", "id", "evidence_sha256", "evidence"})
        cases.append({"id": item["id"], "evidence": item["evidence"]})
    replayed = prepare_reference_review_packet(
        {
            "plan": request["plan"],
            "plan_fingerprint": request["plan_fingerprint"],
            "cases": cases,
        }
    )
    if encode_artifact(packet) != encode_artifact(replayed):
        raise ArtifactError("reference_review_packet_replay_mismatch")
    return {
        "verified": True,
        "fingerprint": replayed["fingerprint"],
        "case_count": len(cases),
    }


def _review_assignment(value: dict[str, Any]) -> tuple[str, str]:
    reviewer, role = _identifier(value.get("reviewer")), value.get("role")
    if role not in ("primary", "adjudication"):
        raise ArtifactError("invalid_reference_review_assignment")
    return reviewer, role


def _read_issued_packets(
    cohort: dict[str, Any], value: Any
) -> dict[str, tuple[set[str], set[tuple[str, str]]]]:
    if not isinstance(value, list) or not value:
        raise ArtifactError("invalid_reference_review_packets")
    packets: dict[str, tuple[set[str], set[tuple[str, str]]]] = {}
    for item in value:
        issue = _exact(item, {"packet", "expected_packet_fingerprint", "assignments"})
        packet = issue["packet"]
        pin = _pin(issue["expected_packet_fingerprint"])
        if pin in packets:
            raise ArtifactError("duplicate_reference_review_packet")
        verify_reference_review_packet(
            {**cohort, "packet": packet, "expected_packet_fingerprint": pin}
        )
        assignments = issue["assignments"]
        if not isinstance(assignments, list) or not assignments:
            raise ArtifactError("invalid_reference_review_assignments")
        roster = {
            _review_assignment(_exact(assignment, {"reviewer", "role"}))
            for assignment in assignments
        }
        if len(roster) != len(assignments):
            raise ArtifactError("duplicate_reference_review_assignment")
        packets[pin] = ({view["id"] for view in packet["views"]}, roster)
    return packets


def _seal_review_assignments(
    cohort: dict[str, Any], packets: dict[str, tuple[set[str], set[tuple[str, str]]]]
) -> dict[str, Any]:
    by_case: dict[str, dict[str, str]] = {
        row["id"]: {} for row in cohort["plan"]["rows"]
    }
    issued = []
    for pin, (case_ids, roster) in sorted(packets.items()):
        assignments = dict(roster)
        if len(roster) > 3 or len(assignments) != len(roster):
            raise ArtifactError("invalid_reference_review_case_assignments")
        for case_id in sorted(case_ids):
            assigned = by_case[case_id]
            if assigned.keys() & assignments.keys() or len(assigned) + len(roster) > 3:
                raise ArtifactError("invalid_reference_review_case_assignments")
            assigned.update(assignments)
        issued.append(
            {
                "packet_fingerprint": pin,
                "case_ids": sorted(case_ids),
                "assignments": [
                    {"reviewer": reviewer, "role": role}
                    for reviewer, role in sorted(roster)
                ],
            }
        )
    for reviewers in by_case.values():
        roles = list(reviewers.values())
        if roles.count("primary") > 2 or roles.count("adjudication") > 1:
            raise ArtifactError("invalid_reference_review_case_assignments")
        if roles.count("primary") != 2:
            raise ArtifactError("incomplete_reference_review_assignments")
    return _seal(
        {
            "schema": REFERENCE_REVIEW_ASSIGNMENT_SCHEMA,
            "plan_fingerprint": cohort["plan_fingerprint"],
            "packets": issued,
        }
    )


def prepare_reference_review_assignments(value: Any) -> dict[str, Any]:
    """Pin a complete, independently assigned roster before collecting reviews."""
    _bounded(value, REFERENCE_COHORT_VERIFY_BYTES)
    request = _exact(value, {"plan", "plan_fingerprint", "packets"})
    cohort = {
        "plan": _pinned_reference_cohort(request["plan"], request["plan_fingerprint"]),
        "plan_fingerprint": request["plan_fingerprint"],
    }
    return _seal_review_assignments(
        cohort, _read_issued_packets(cohort, request["packets"])
    )


def assemble_reference_review_submissions(value: Any) -> dict[str, Any]:
    """Assemble a cohort check request from assigned, replayed review packets."""
    _bounded(value, REFERENCE_COHORT_VERIFY_BYTES)
    fields = {"plan", "plan_fingerprint", "packets", "submissions"}
    pinned = isinstance(value, dict) and "expected_assignment_fingerprint" in value
    if pinned:
        fields.add("expected_assignment_fingerprint")
    request = _exact(value, fields)
    cohort = {
        "plan": _pinned_reference_cohort(request["plan"], request["plan_fingerprint"]),
        "plan_fingerprint": request["plan_fingerprint"],
    }
    packets = _read_issued_packets(cohort, request["packets"])
    if pinned:
        sealed = _seal_review_assignments(cohort, packets)
        if sealed["fingerprint"] != _pin(request["expected_assignment_fingerprint"]):
            raise ArtifactError("reference_review_assignment_pin_mismatch")

    reviews = _read_packet_submissions(
        cohort["plan_fingerprint"], packets, request["submissions"]
    )
    return _checked_reference_collection(cohort, reviews)


def _read_packet_submissions(
    plan_fingerprint: str,
    packets: dict[str, tuple[set[str], set[tuple[str, str]]]],
    submissions: Any,
) -> dict[str, list[dict[str, Any]]]:
    if not isinstance(submissions, list):
        raise ArtifactError("invalid_reference_review_submissions")
    submitted: set[tuple[str, tuple[str, str]]] = set()
    reviews: dict[str, list[dict[str, Any]]] = {}
    for item in submissions:
        submission = _exact(
            item, {"schema", "plan_fingerprint", "packet_fingerprint", "reviews"}
        )
        if submission["schema"] != REFERENCE_REVIEW_SUBMISSION_SCHEMA:
            raise ArtifactError("unsupported_reference_review_submission")
        pin = _pin(submission["packet_fingerprint"])
        if pin not in packets or submission["plan_fingerprint"] != plan_fingerprint:
            raise ArtifactError("reference_review_submission_pin_mismatch")
        case_ids, roster = packets[pin]
        entries = submission["reviews"]
        if not isinstance(entries, dict) or not entries or entries.keys() - case_ids:
            raise ArtifactError("invalid_reference_review_submission_cases")
        owner = None
        for case_id, receipts in entries.items():
            if (
                not isinstance(receipts, list)
                or len(receipts) != 1
                or not isinstance(receipts[0], dict)
            ):
                raise ArtifactError("invalid_reference_review_submission_receipt")
            receipt = receipts[0]
            assignment = _review_assignment(receipt)
            if assignment not in roster or (owner is not None and assignment != owner):
                raise ArtifactError("reference_review_submission_assignment_mismatch")
            owner = assignment
            reviews.setdefault(case_id, []).append(receipt.copy())
        assert owner is not None
        key = (pin, owner)
        if key in submitted:
            raise ArtifactError("duplicate_reference_review_submission")
        submitted.add(key)
    return reviews


def _checked_reference_collection(
    cohort: dict[str, Any], reviews: dict[str, list[dict[str, Any]]]
) -> dict[str, Any]:
    merged = {**cohort, "reviews": reviews}
    collect_reference_cohort(merged)
    for receipts in reviews.values():
        receipts.sort(key=lambda receipt: receipt["id"])
    return merged


def _source_manifest(case: dict[str, Any], view: dict[str, Any]) -> dict[str, str]:
    return {
        "id": view["id"],
        "group": case["group"],
        "source_sha256": case["source_sha256"],
        "evidence_sha256": view["evidence_sha256"],
    }


def prepare_calibration_manifest_row(value: Any) -> dict[str, str]:
    return _source_manifest(*_read_source_case(value))


def prepare_calibration_row(value: Any) -> dict[str, Any]:
    _bounded(value, PLAN_BYTES)
    request = _exact(deepcopy(value), {"case", "reviews"})
    case, view = _read_source_case(request["case"])
    row = _source_manifest(case, view)
    reviews = request["reviews"]
    _read_review_receipts({**row, "reviews": reviews}, set())
    return _source_calibration_row(row, case, reviews)


def _source_calibration_row(
    row: dict[str, str], case: dict[str, Any], reviews: list[dict[str, Any]]
) -> dict[str, Any]:
    observation = case["observation"]
    return {
        **row,
        "instrument": case["instrument"],
        "prediction": None
        if observation is None
        else {
            **case["instrument"],
            **observation,
            "evidence_sha256": row["evidence_sha256"],
        },
        "reviews": reviews,
    }


def _reviewed_source_rows(
    reference: Any, cases: Any
) -> tuple[list[dict[str, Any]], float]:
    verify_reference_cohort(reference)
    collection = reference["input"]
    plan = collection["plan"]
    if isinstance(cases, dict):
        from .judge_score_review import collect_judge_score_review_cases

        archive = _exact(cases, {"kind", "source"})
        if archive["kind"] != "judge-scores":
            raise ArtifactError("unsupported_calibration_case_source")
        cases = collect_judge_score_review_cases({
            "source": archive["source"],
            "cohort": {"plan": plan, "plan_fingerprint": collection["plan_fingerprint"]},
        })["cases"]
    manifest = _rows(plan["rows"], _SOURCE_MANIFEST_FIELDS, with_labels=False)
    if not isinstance(cases, list) or len(cases) != len(manifest):
        raise ArtifactError("calibration_reference_case_coverage_mismatch")
    remaining = {row["id"]: row for row in manifest}
    rows = []
    for value in cases:
        case, view = _read_source_case(value)
        row = _source_manifest(case, view)
        if remaining.pop(row["id"], None) != row:
            raise ArtifactError("calibration_reference_case_pin_mismatch")
        reviews = collection["reviews"].get(row["id"], [])
        rows.append(
            _source_calibration_row(
                row, case, sorted(reviews, key=lambda receipt: receipt["id"])
            )
        )
    return rows, _proportion(plan["agreement_tolerance"])


def fit_judge_from_reference_cohort(value: Any) -> dict[str, Any]:
    """Join a verified review cohort to source observations and reserve the holdout."""
    _bounded(value, REFERENCE_COHORT_CALIBRATION_BYTES)
    request = _exact(value, {"reference", "cases", "instrument", "policy", "holdout"})
    policy = _read_policy(request["policy"])
    holdout = _exact(request["holdout"], {"plan", "plan_fingerprint"})
    holdout_plan = _pinned_reference_cohort(
        holdout["plan"], holdout["plan_fingerprint"]
    )
    rows, tolerance = _reviewed_source_rows(request["reference"], request["cases"])
    if (
        policy["agreement_tolerance"] != tolerance
        or tolerance != holdout_plan["agreement_tolerance"]
    ):
        raise ArtifactError("calibration_reference_tolerance_mismatch")
    return fit_judge_threshold(
        {
            "schema": SOURCE_PLAN_SCHEMA,
            "instrument": request["instrument"],
            "policy": policy,
            "calibration_rows": rows,
            "holdout_manifest": holdout_plan["rows"],
        }
    )


def qualify_judge_from_reference_cohort(value: Any) -> dict[str, Any]:
    """Apply a retained fit to the original reviews and observations for its holdout."""
    _bounded(value, REFERENCE_COHORT_CALIBRATION_BYTES)
    request = _exact(value, {"reference", "cases", "fit", "fit_fingerprint"})
    rows, tolerance = _reviewed_source_rows(request["reference"], request["cases"])
    qualification = qualify_judge_threshold(
        {
            "fit": request["fit"],
            "fit_fingerprint": request["fit_fingerprint"],
            "holdout_rows": rows,
        }
    )
    if qualification["fit"]["plan"]["policy"]["agreement_tolerance"] != tolerance:
        raise ArtifactError("calibration_reference_tolerance_mismatch")
    return qualification


def fit_judge_threshold(value: Any) -> dict[str, Any]:
    _bounded(value, PLAN_BYTES)
    plan = _exact(
        deepcopy(value),
        {"schema", "instrument", "policy", "calibration_rows", "holdout_manifest"},
    )
    if plan["schema"] not in (PLAN_SCHEMA, SOURCE_PLAN_SCHEMA):
        raise ArtifactError("unsupported_calibration_plan")
    source_bound = plan["schema"] == SOURCE_PLAN_SCHEMA
    fields = _SOURCE_MANIFEST_FIELDS if source_bound else _MANIFEST_FIELDS
    instrument = _read_instrument(plan["instrument"])
    policy = _read_policy(plan["policy"])
    rows = _rows(plan["calibration_rows"], fields, with_labels=True)
    manifest = _rows(plan["holdout_manifest"], fields, with_labels=False)
    if any(
        {row[key] for row in rows} & {row[key] for row in manifest} for key in fields
    ):
        raise ArtifactError("calibration_holdout_overlap")
    data = _observations(
        rows,
        instrument,
        policy["agreement_tolerance"],
        set(),
        set(),
        allow_missing=source_bound,
    )
    trials = [
        _threshold_report(data, threshold, policy) for threshold in policy["thresholds"]
    ]
    eligible = [trial for trial in trials if trial["decision"] == "pass"]

    def rank(trial):
        counts = trial["counts"]
        false_positive = Fraction(counts["fp"], counts["fp"] + counts["tn"])
        false_negative = Fraction(counts["fn"], counts["fn"] + counts["tp"])
        return false_positive + false_negative, false_positive, -trial["threshold"]

    selected = min(eligible, key=rank, default=None)
    return _seal(
        {
            "schema": SOURCE_FIT_SCHEMA if source_bound else FIT_SCHEMA,
            "engine_version": __version__,
            "plan": {
                "schema": plan["schema"],
                "instrument": instrument,
                "policy": policy,
                "calibration_rows": rows,
                "holdout_manifest": manifest,
            },
            "references": _references(data),
            "trials": trials,
            "threshold": selected["threshold"] if selected else None,
            "decision": "pass"
            if selected
            else "inconclusive"
            if trials[0]["decision"] == "inconclusive"
            else "fail",
        }
    )


def qualify_judge_threshold(value: Any) -> dict[str, Any]:
    _bounded(value, RECORD_BYTES)
    request = _exact(value, {"fit", "fit_fingerprint", "holdout_rows"})
    fit = _verified_fit(request["fit"])
    if _pin(request["fit_fingerprint"]) != fit["fingerprint"]:
        raise ArtifactError("calibration_fit_fingerprint_mismatch")
    if fit["decision"] != "pass":
        raise ArtifactError("calibration_threshold_not_selected")
    plan = fit["plan"]
    source_bound = plan["schema"] == SOURCE_PLAN_SCHEMA
    fields = _SOURCE_MANIFEST_FIELDS if source_bound else _MANIFEST_FIELDS
    rows = _rows(deepcopy(request["holdout_rows"]), fields, with_labels=True)
    if [{key: row[key] for key in fields} for row in rows] != plan["holdout_manifest"]:
        raise ArtifactError("calibration_holdout_manifest_mismatch")
    used_responses = {
        row["prediction"]["request_id"]
        for row in plan["calibration_rows"]
        if row["prediction"] is not None
    }
    used_judgments = {
        review["id"] for row in plan["calibration_rows"] for review in row["reviews"]
    }
    data = _observations(
        rows,
        plan["instrument"],
        plan["policy"]["agreement_tolerance"],
        used_responses,
        used_judgments,
        allow_missing=source_bound,
    )
    result = _threshold_report(data, fit["threshold"], plan["policy"])
    return _seal(
        {
            "schema": SOURCE_QUALIFICATION_SCHEMA
            if source_bound
            else QUALIFICATION_SCHEMA,
            "engine_version": __version__,
            "fit": fit,
            "fit_fingerprint": fit["fingerprint"],
            "holdout_rows": rows,
            "references": _references(data),
            "assessment": result,
            "decision": result["decision"],
        }
    )


def _verified_fit(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict) or value.get("schema") not in (
        FIT_SCHEMA,
        SOURCE_FIT_SCHEMA,
    ):
        raise ArtifactError("unsupported_calibration_fit")
    fit = fit_judge_threshold(value.get("plan"))
    if encode_artifact(fit) != _bounded(value, RECORD_BYTES):
        raise ArtifactError("calibration_fit_replay_mismatch")
    return fit


def verify_calibration_request(value: Any) -> dict[str, Any]:
    """Replay a qualification or check a bounded batch of observed review views."""
    if (
        isinstance(value, dict)
        and value.get("schema") == "open-evals-calibration-evidence-disjointness-v1"
    ):
        request = _exact(
            value, {"schema", "qualification_evidence_sha256", "release_evidence"}
        )
        pins, observed = (
            request["qualification_evidence_sha256"],
            request["release_evidence"],
        )
        if (
            not isinstance(pins, list)
            or not 1 <= len(pins) <= 2 * _MAX_ROWS
            or not isinstance(observed, list)
            or not 1 <= len(observed) <= 16
        ):
            raise ArtifactError("invalid_calibration_evidence_disjointness_request")
        excluded = {_pin(pin) for pin in pins}
        for evidence in observed:
            digest = project_blind_review({"id": "release-case", "evidence": evidence})[
                "evidence_sha256"
            ]
            if digest in excluded:
                raise ArtifactError("calibration_release_evidence_overlap")
        return {"verified": True, "observed_count": len(observed)}
    return verify_judge_calibration(value)


def verify_judge_calibration(value: Any) -> dict[str, Any]:
    if isinstance(value, dict) and value.get("schema") in (
        QUALIFICATION_SCHEMA,
        SOURCE_QUALIFICATION_SCHEMA,
    ):
        report = qualify_judge_threshold(
            {
                "fit": value.get("fit"),
                "fit_fingerprint": value.get("fit_fingerprint"),
                "holdout_rows": value.get("holdout_rows"),
            }
        )
        if encode_artifact(report) != _bounded(value, RECORD_BYTES):
            raise ArtifactError("calibration_qualification_replay_mismatch")
    else:
        report = _verified_fit(value)
    return {
        "verified": True,
        "fingerprint": report["fingerprint"],
        "decision": report["decision"],
    }
