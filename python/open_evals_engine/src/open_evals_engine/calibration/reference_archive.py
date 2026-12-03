"""Replay a completed host review as an evidence-bound reference cohort."""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal
from hmac import digest
from typing import Any

from ..artifacts import ArtifactError, _bounded_number, encode_artifact
from .blind_review import (
    ARCHIVED_REQUEST_SCHEMA,
    prepare_human_review,
    resolve_blind_review,
)
from .heldout import (
    _fingerprint,
    _pin,
    _pinned_reference_cohort,
    _read_instrument,
    collect_reference_cohort,
    project_blind_review,
    verify_reference_cohort,
)


@dataclass(frozen=True)
class ArchivedReference:
    """One source row and its immutable judgments, loaded by the authorized host."""

    source_sha256: str
    evidence: dict[str, Any]
    judgments: list[dict[str, Any]]
    resolution: dict[str, Any]


def archive_reference_source_sha256(archive_sha256: str, row_id: str) -> str:
    """Identify a source row even when many rows share one result archive."""
    if not isinstance(row_id, str) or not row_id:
        raise ArtifactError("invalid_reference_archive_identity")
    return _fingerprint(
        ["open-evals-reference-archive-source-v1", _pin(archive_sha256), row_id]
    )


def project_archived_reference_rows(
    reference: dict[str, Any],
    *,
    archive_sha256: str,
    row_ids: dict[str, str],
    receipts: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """Join immutable votes and fresh, evidence-bound scores from the same archive."""
    verify_reference_cohort(reference)
    source = reference["input"]
    cases = source["plan"]["rows"]
    aliases = {case["id"] for case in cases}
    if row_ids.keys() != aliases or receipts.keys() != aliases:
        raise ArtifactError("reference_archive_row_coverage_mismatch")
    rows, seen = [], set()
    for case in cases:
        alias = case["id"]
        receipt = receipts[alias]
        evidence = receipt.get("reference")
        response_id = receipt.get("response_id")
        if (
            not isinstance(evidence, dict)
            or evidence.keys() != {"evidence_sha256", "provider", "model"}
            or receipt.get("cached") is not False
            or not isinstance(response_id, str)
            or not response_id
            or evidence["evidence_sha256"] != case["evidence_sha256"]
            or archive_reference_source_sha256(archive_sha256, row_ids[alias])
            != case.get("source_sha256")
        ):
            raise ArtifactError("reference_archive_judge_evidence_mismatch")
        _pin(receipt["rubric_sha256"])
        instrument = _read_instrument(
            {
                "provider": evidence["provider"],
                "model": evidence["model"],
                "prompt_sha256": receipt["instrument_sha256"],
            }
        )
        request_id = _fingerprint(
            ["open-evals-reference-observation-v1", instrument["provider"], response_id]
        )
        if request_id in seen or (rows and instrument != rows[0]["instrument"]):
            raise ArtifactError("reference_archive_judge_instrument_mismatch")
        seen.add(request_id)
        rows.append(
            {
                **case,
                "instrument": instrument,
                "prediction": {
                    **instrument,
                    "request_id": request_id,
                    "evidence_sha256": case["evidence_sha256"],
                    "score": round(_bounded_number(receipt["score"], 0, 100) / 100, 6),
                },
                "reviews": source["reviews"][alias],
            }
        )
    return {"reference": reference, "instrument": rows[0]["instrument"], "rows": rows}


def project_reference_archive(
    *,
    plan: Any,
    plan_fingerprint: str,
    rows: dict[str, ArchivedReference],
    pseudonym_key: bytes,
) -> dict[str, Any]:
    """Return a standard replay request, keeping source evidence and IDs in the host."""
    plan = _pinned_reference_cohort(plan, plan_fingerprint)
    if rows.keys() != {row["id"] for row in plan["rows"]}:
        raise ArtifactError("reference_archive_row_coverage_mismatch")

    reviews, expected = {}, {}
    for case in plan["rows"]:
        alias = case["id"]
        archive = rows[alias]
        view = project_blind_review({"id": alias, "evidence": archive.evidence})
        if (
            case.get("source_sha256") != archive.source_sha256
            or case["evidence_sha256"] != view["evidence_sha256"]
        ):
            raise ArtifactError("reference_archive_evidence_mismatch")
        reviews[alias], expected[alias] = _project_votes(
            archive.judgments,
            archive.resolution,
            case["evidence_sha256"],
            pseudonym_key,
        )

    request = {"plan": plan, "plan_fingerprint": plan_fingerprint, "reviews": reviews}
    report = collect_reference_cohort(request)
    for case in report["references"]:
        _require_resolution(case["resolution"], expected[case["id"]])
    return {
        "input": request,
        "report": report,
        "expected_report_fingerprint": report["fingerprint"],
    }


def _project_votes(
    judgments: list[dict[str, Any]],
    resolution: dict[str, Any],
    evidence_sha256: str,
    pseudonym_key: bytes,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    if len(pseudonym_key) != 32:
        raise ArtifactError("invalid_reference_archive_pseudonym_key")

    def opaque(domain: str, identifier: str) -> str:
        if not isinstance(identifier, str) or not identifier:
            raise ArtifactError("invalid_reference_archive_identity")
        return digest(
            pseudonym_key, encode_artifact([domain, identifier]), "sha256"
        ).hex()

    votes = sorted(
        (
            {
                **judgment,
                "id": opaque("judgment", judgment["id"]),
                "reviewer": opaque("reviewer", judgment["reviewer"]),
                "evidence_sha256": evidence_sha256,
            }
            for judgment in judgments
        ),
        key=lambda vote: vote["id"],
    )
    expected = _resolution_terms(resolution)
    expected["source_judgment_ids"] = {
        opaque("judgment", identifier)
        for identifier in resolution["source_judgment_ids"]
    }
    return votes, expected


def _resolution_terms(resolution: dict[str, Any]) -> dict[str, Any]:
    return {
        "source_judgment_ids": set(resolution["source_judgment_ids"]),
        "outcome_key": resolution["outcome_key"],
        "normalized_score": Decimal(str(resolution["normalized_score"])),
        "agreement_score": Decimal(str(resolution["agreement_score"])),
    }


def _require_resolution(actual: Any, expected: dict[str, Any]) -> None:
    if actual is None or _resolution_terms(actual) != expected:
        raise ArtifactError("reference_archive_resolution_mismatch")


def project_archived_pairwise_review(
    *,
    request: dict[str, Any],
    votes: dict[str, tuple[list[dict[str, Any]], dict[str, Any]]],
    pseudonym_key: bytes,
) -> dict[str, Any]:
    """Bind archived votes to the exact source assignment and reviewer view."""
    if request.get("schema") != ARCHIVED_REQUEST_SCHEMA:
        raise ArtifactError("pairwise_archive_review_required")
    plan = prepare_human_review(request)
    if votes.keys() != {item["row_id"] for item in plan["items"]}:
        raise ArtifactError("reference_archive_row_coverage_mismatch")
    reviews, expected = {}, {}
    for item in plan["items"]:
        view = item["view"]
        judgments, resolution = votes[item["row_id"]]
        reviews[view["id"]], expected[view["id"]] = _project_votes(
            judgments, resolution, view["evidence_sha256"], pseudonym_key
        )
    resolved = resolve_blind_review(
        {
            "plan": plan,
            "expected_plan_fingerprint": plan["fingerprint"],
            "reviews": reviews,
        }
    )
    for item in resolved["items"]:
        _require_resolution(item["resolution"], expected[item["id"]])
    return {
        "human_review_request": request,
        "human_plan": plan,
        "human_reviews": reviews,
    }
