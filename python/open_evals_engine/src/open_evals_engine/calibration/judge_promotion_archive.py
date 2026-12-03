"""Bind qualified judge evidence to its owner-controlled archive records."""

from __future__ import annotations

from collections.abc import Callable, Iterable
from typing import Any, Literal

from ..artifacts import (
    PLAN_BYTES,
    RECORD_BYTES,
    ArtifactError,
    _fingerprint,
    encode_artifact,
)
from ..judge_scores import _bounded, import_judge_scores
from .heldout import collect_reference_cohort
from .judge_promotion import RECORD_SCHEMA, _promotion_sources
from .judge_score_review import prepare_judge_score_review
from .judge_score_sources import verify_judge_score_calibration
from .paired import _ID, _exact, _identity

RESERVATION_SCHEMA = "open-evals-judge-promotion-archive-reservation-v1"
PromotionArchiveKind = Literal["scores", "reviews"]
PromotionArchiveReader = Callable[[PromotionArchiveKind, str], dict[str, Any]]


def prepare_retained_promotion_scores(
    artifact: Any, *, canonical_cases: Iterable[dict[str, Any]]
) -> dict[str, Any]:
    """Derive aliases from a host's authorized frozen input and output pairs."""
    import_judge_scores(artifact)
    subjects, used_rows = {}, set()
    for raw in canonical_cases:
        case = _exact(raw, {"row_id", "input", "output"})
        row_id = case["row_id"]
        if not isinstance(row_id, str) or not row_id or row_id in used_rows:
            raise ArtifactError("invalid_judge_promotion_archive_case_id")
        key = _fingerprint([case["input"], case["output"]])
        if key in subjects:
            raise ArtifactError("judge_promotion_archive_subject_ambiguous")
        subjects[key] = row_id
        used_rows.add(row_id)
    aliases = {}
    for row in artifact["request"]["cases"]:
        case = row["case"]
        key = _fingerprint([case["input"], case["output"]])
        row_id = subjects.pop(key, None)
        if row_id is None:
            raise ArtifactError("judge_promotion_archive_subject_mismatch")
        aliases[case["row_id"]] = row_id
    if subjects:
        raise ArtifactError("judge_promotion_archive_case_coverage_mismatch")
    return {"artifact": artifact, "case_ids": aliases}


def prepare_retained_promotion_reviews(
    artifact: Any, *, score_archive: dict[str, Any]
) -> dict[str, Any]:
    """Bind the approved reviews to the archived source of their blind packet."""
    collect_reference_cohort(artifact)
    source = _exact(score_archive, {"artifact", "case_ids"})
    plan = artifact["plan"]
    groups = {row["id"]: row["group"] for row in plan["rows"]}
    archive = source["artifact"]
    expected = prepare_judge_score_review(
        {
            "score_plan": {
                key: archive[key] for key in ("request", "expected_plan_fingerprint")
            },
            "groups": groups,
            "cohort_id": plan["cohort_id"],
            "agreement_tolerance": plan["agreement_tolerance"],
        }
    )
    if expected["plan_fingerprint"] != artifact["plan_fingerprint"]:
        raise ArtifactError("judge_promotion_archive_review_source_mismatch")
    if source["case_ids"].keys() != groups.keys():
        raise ArtifactError("judge_promotion_archive_case_coverage_mismatch")
    return {"artifact": artifact, "case_ids": source["case_ids"]}


def _review_inputs(request: dict[str, Any]) -> list[dict[str, Any]]:
    agreement = request["studies"]["agreement"]
    return [
        {**agreement["plan"]["reference"], "reviews": agreement["reviews"]},
        request["accuracy"]["fit"]["reference"]["input"],
        request["accuracy"]["holdout"]["reference"]["input"],
    ]


def _expected_archives(
    request: dict[str, Any],
) -> dict[PromotionArchiveKind, dict[str, tuple[dict[str, Any], set[str]]]]:
    scores = {
        _fingerprint(item["archive"]): (
            item["archive"],
            {row["row_id"] for row in item["report"]["plan"]["rows"]},
        )
        for item in _promotion_sources(request)
    }
    reviews = {
        _fingerprint(study): (study, {row["id"] for row in study["plan"]["rows"]})
        for study in _review_inputs(request)
    }
    return {"scores": scores, "reviews": reviews}


def _archive_locations(value: Any, artifacts: dict[str, Any]) -> dict[str, str]:
    if not isinstance(value, dict) or value.keys() != artifacts.keys():
        raise ArtifactError("judge_promotion_archive_reservations_incomplete")
    locations = {pin: _identity(location, _ID) for pin, location in value.items()}
    if len(set(locations.values())) != len(locations):
        raise ArtifactError("judge_promotion_archive_location_reused")
    return locations


def bind_archived_judge_promotion(
    submission: Any,
    reservation: Any,
    *,
    load_archive: PromotionArchiveReader,
) -> dict[str, str]:
    """Recover canonical cases from originals read under the host's authority.

    The loader resolves a location under the authenticated owner and returns
    the immutable artifact and the case IDs stored with it. Request-supplied
    aliases never enter the binding.
    """
    source = _exact(submission, {"request", "record", "fingerprint"})
    record = source["record"]
    if not isinstance(record, dict) or record.get("schema") != RECORD_SCHEMA:
        raise ArtifactError("archive_binding_requires_judge_promotion")
    _bounded(reservation, PLAN_BYTES)
    stored = _exact(reservation, {"schema", "scores", "reviews"})
    if stored["schema"] != RESERVATION_SCHEMA:
        raise ArtifactError("invalid_judge_promotion_archive_reservation")
    verify_judge_score_calibration(
        {
            "request": source["request"],
            "record": record,
            "expected_fingerprint": source["fingerprint"],
        }
    )
    expected = _expected_archives(source["request"])
    locations = {
        kind: _archive_locations(stored[kind], artifacts)
        for kind, artifacts in expected.items()
    }

    aliases: dict[str, str] = {}
    canonical: dict[str, str] = {}
    for kind, artifacts in expected.items():
        for pin, (artifact, case_ids) in artifacts.items():
            saved = load_archive(kind, locations[kind][pin])
            entry = _exact(saved, {"artifact", "case_ids"})
            _bounded(entry, RECORD_BYTES + PLAN_BYTES)
            if encode_artifact(entry["artifact"]) != encode_artifact(artifact):
                raise ArtifactError("judge_promotion_archive_artifact_mismatch")
            rows = entry["case_ids"]
            if not isinstance(rows, dict) or rows.keys() != case_ids:
                raise ArtifactError("judge_promotion_archive_case_coverage_mismatch")
            for alias, row_id in rows.items():
                if not isinstance(row_id, str) or not row_id:
                    raise ArtifactError("invalid_judge_promotion_archive_case_id")
                if (
                    aliases.setdefault(alias, row_id) != row_id
                    or canonical.setdefault(row_id, alias) != alias
                ):
                    raise ArtifactError("judge_promotion_archive_case_binding_conflict")
    return aliases
