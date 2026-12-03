"""Issue blind adjudication packets from pinned primary review receipts."""

from typing import Any

from ..artifacts import ArtifactError
from .heldout import (
    REFERENCE_COHORT_VERIFY_BYTES,
    _bounded,
    _checked_reference_collection,
    _exact,
    _fingerprint,
    _pin,
    _read_packet_submissions,
    _seal,
    assemble_reference_review_submissions,
    collect_reference_cohort,
    prepare_reference_cohort,
    prepare_reference_review_packet,
)

SCHEMA = "open-evals-reference-adjudication-plan-v1"


def _prepare(value: Any) -> tuple[dict[str, Any], dict[str, Any]]:
    request = _exact(
        value,
        {
            "plan",
            "plan_fingerprint",
            "packets",
            "expected_assignment_fingerprint",
            "submissions",
        },
    )
    primary = assemble_reference_review_submissions(request)
    reviews = primary["reviews"]
    if any(
        receipt["role"] != "primary"
        for receipts in reviews.values()
        for receipt in receipts
    ):
        raise ArtifactError("reference_adjudication_requires_primary_submissions")

    assigned = {}
    for entry in request["packets"]:
        reviewer = next(
            (
                item["reviewer"]
                for item in entry["assignments"]
                if item["role"] == "adjudication"
            ),
            None,
        )
        if reviewer is not None:
            for view in entry["packet"]["views"]:
                assigned[view["id"]] = (reviewer, view["evidence"])

    report = collect_reference_cohort(primary)
    cases = {}
    pending, unassigned = [], []
    for ref in report["references"]:
        case_id = ref["id"]
        if ref["resolution"] is not None:
            continue
        if len(reviews.get(case_id, [])) != 2:
            pending.append(case_id)
        elif case_id not in assigned:
            unassigned.append(case_id)
        else:
            reviewer, evidence = assigned[case_id]
            cases.setdefault(reviewer, []).append({"id": case_id, "evidence": evidence})

    pins = {
        "plan_fingerprint": primary["plan_fingerprint"],
        "assignment_fingerprint": request["expected_assignment_fingerprint"],
        "primary_reviews_sha256": _fingerprint(reviews),
    }
    cohort = None
    packets = []
    if cases:
        eligible = {case["id"] for group in cases.values() for case in group}
        cohort = prepare_reference_cohort(
            {
                **primary["plan"],
                "cohort_id": "adjudication:" + _fingerprint(pins),
                "rows": [
                    row for row in primary["plan"]["rows"] if row["id"] in eligible
                ],
            }
        )
        packets = [
            {
                "reviewer": reviewer,
                "packet": prepare_reference_review_packet({**cohort, "cases": group}),
            }
            for reviewer, group in sorted(cases.items())
        ]
    return _seal(
        {
            "schema": SCHEMA,
            **pins,
            "cohort": cohort,
            "packets": packets,
            "pending_primary_case_ids": pending,
            "unassigned_case_ids": unassigned,
        }
    ), primary


def prepare_reference_adjudication(value: Any) -> dict[str, Any]:
    """Issue only cases with conflicting primary judgments and a sealed adjudicator."""
    return _prepare(value)[0]


def collect_reference_adjudication(value: Any) -> dict[str, Any]:
    """Replay the issuance, then combine primary and admissible adjudicator receipts."""
    _bounded(value, REFERENCE_COHORT_VERIFY_BYTES)
    request = _exact(
        value, {"primary", "expected_adjudication_fingerprint", "submissions"}
    )
    issued, primary = _prepare(request["primary"])
    if issued["fingerprint"] != _pin(request["expected_adjudication_fingerprint"]):
        raise ArtifactError("reference_adjudication_pin_mismatch")
    packets = {
        item["packet"]["fingerprint"]: (
            {view["id"] for view in item["packet"]["views"]},
            {(item["reviewer"], "adjudication")},
        )
        for item in issued["packets"]
    }
    cohort = issued["cohort"]
    adjudications = _read_packet_submissions(
        cohort["plan_fingerprint"] if cohort else "", packets, request["submissions"]
    )
    reviews = primary.pop("reviews")
    for case_id, receipts in adjudications.items():
        reviews[case_id].extend(receipts)
    return _checked_reference_collection(primary, reviews)
