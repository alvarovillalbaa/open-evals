"""Replay judge fallback through an authorized reader of frozen score archives."""

from __future__ import annotations

from typing import Any

from ..artifacts import PLAN_BYTES, RECORD_BYTES, ArtifactError, _fingerprint
from ..judge_scores import _bounded, import_judge_scores
from .judge_fallback import (
    PLAN_BYTES as ADMISSION_BYTES,
)
from .judge_fallback import (
    prepare_judge_fallback,
    route_judge_fallback,
    run_judge_fallback,
)
from .judge_promotion_archive import (
    PromotionArchiveReader,
    bind_archived_judge_promotion,
)
from .paired import _ID, _PIN, _exact, _identity

REQUEST_SCHEMA = "open-evals-archived-judge-fallback-request-v1"
ROUTE_SCHEMA = "open-evals-archived-judge-fallback-route-v1"
RESULT_SCHEMA = "open-evals-archived-judge-fallback-result-v1"
REQUEST_BYTES = ADMISSION_BYTES + PLAN_BYTES + 2048


def _read_scores(
    reference: Any, load_archive: PromotionArchiveReader
) -> tuple[dict[str, Any], dict[str, str]]:
    source = _exact(reference, {"archive_id", "artifact_sha256"})
    archive_id = _identity(source["archive_id"], _ID)
    pin = _identity(source["artifact_sha256"], _PIN)
    entry = _exact(load_archive("scores", archive_id), {"artifact", "case_ids"})
    _bounded(entry, RECORD_BYTES + PLAN_BYTES)
    archive, case_ids = entry["artifact"], entry["case_ids"]
    if _fingerprint(archive) != pin:
        raise ArtifactError("judge_fallback_archive_pin_mismatch")
    report = import_judge_scores(archive)
    if (
        not isinstance(case_ids, dict)
        or case_ids.keys() != {row["row_id"] for row in report["results"]}
        or any(not isinstance(case, str) or not case for case in case_ids.values())
        or len(set(case_ids.values())) != len(case_ids)
    ):
        raise ArtifactError("judge_fallback_archive_case_coverage_mismatch")
    return {
        "archive": archive,
        "report": report,
        "expected_fingerprint": report["fingerprint"],
    }, case_ids


def replay_archived_judge_fallback(
    value: Any, *, load_archive: PromotionArchiveReader
) -> dict[str, Any]:
    """Route retained scores or finalize a previously pinned owner-bound route."""
    _bounded(value, REQUEST_BYTES)
    request = _exact(
        value,
        {
            "schema",
            "admission",
            "expected_plan_fingerprint",
            "promotion_reservation",
            "candidate",
            "expected_route_fingerprint",
            "previous",
        },
    )
    if request["schema"] != REQUEST_SCHEMA:
        raise ArtifactError("invalid_judge_fallback_archive_request")
    route_pin = request["expected_route_fingerprint"]
    if route_pin is None:
        if request["previous"] is not None:
            raise ArtifactError("judge_fallback_archive_route_pin_required")
    else:
        _identity(route_pin, _PIN)

    admission = request["admission"]
    plan = prepare_judge_fallback(admission)
    if plan["fingerprint"] != request["expected_plan_fingerprint"]:
        raise ArtifactError("judge_fallback_plan_pin_mismatch")
    promotion, reservation = admission["promotion"], request["promotion_reservation"]
    qualified_cases = bind_archived_judge_promotion(
        {
            "request": promotion["request"],
            "record": promotion["record"],
            "fingerprint": promotion["expected_fingerprint"],
        },
        reservation,
        load_archive=load_archive,
    )

    source, candidate_cases = _read_scores(request["candidate"], load_archive)
    route_input = {
        "admission": admission,
        "expected_plan_fingerprint": plan["fingerprint"],
        "candidate": source,
    }
    route = route_judge_fallback(route_input)
    bound = {
        "schema": ROUTE_SCHEMA,
        "route": route,
        "archive_scope_sha256": _fingerprint(
            {
                "promotion_reservation": reservation,
                "qualification_cases": qualified_cases,
                "candidate_archive": request["candidate"],
                "candidate_cases": candidate_cases,
            }
        ),
    }
    fingerprint = _fingerprint(bound)
    if route_pin is None:
        return {**bound, "fingerprint": fingerprint}
    if fingerprint != route_pin:
        raise ArtifactError("judge_fallback_archive_route_pin_mismatch")

    source = request["previous"]
    previous = None
    if route["dispatch"] is not None:
        previous, previous_cases = _read_scores(source, load_archive)
        if previous_cases != {
            alias: candidate_cases[alias] for alias in route["ungraded_rows"]
        }:
            raise ArtifactError("judge_fallback_archive_candidate_cases_changed")
    elif source is not None:
        raise ArtifactError("judge_fallback_unrequested_source")
    result = run_judge_fallback(
        {
            "routing": route_input,
            "expected_route_fingerprint": route["fingerprint"],
            "previous": previous,
        }
    )
    body = {
        "schema": RESULT_SCHEMA,
        "route_fingerprint": fingerprint,
        "previous": source,
        "result": result,
    }
    return {**body, "fingerprint": _fingerprint(body)}
