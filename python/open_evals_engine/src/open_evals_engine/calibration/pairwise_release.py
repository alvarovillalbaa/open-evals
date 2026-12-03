"""Seal and replay pairwise qualification without carrying private review text."""

from __future__ import annotations

from typing import Any

from ..artifacts import RECORD_BYTES, ArtifactError, _fields, _fingerprint, _identifier
from .blind_review import (
    CAPTURE_REQUEST_SCHEMA,
    HUMAN_REVIEW_INPUT_BYTES,
    prepare_human_review,
)
from .heldout import _bounded, _pin, _proportion
from .pairwise_judge import (
    _STUDY,
    _job,
    _resolve_study,
    _seal_judge_plan,
    _study,
    _view_id,
)
from .pairwise_qualification import (
    PAIRWISE_QUALIFICATION_BYTES,
    _PLAN_FIELDS,
    _qualify_study,
    _seal_qualification,
)

PAIRWISE_RELEASE_PREPARE_BYTES = PAIRWISE_QUALIFICATION_BYTES + HUMAN_REVIEW_INPUT_BYTES
PROJECTION_SCHEMA = "open-evals-pairwise-release-projection-v1"
_PROJECTION_FIELDS = {"schema", "human", "judge", "qualification", "jobs", "sources"}
_HUMAN_FIELDS = {
    "fingerprint",
    "review_id",
    "kind",
    "agreement_tolerance",
    "sources",
    "items",
}
_ITEM_FIELDS = {"row_id", "view", "source_by_label"}
_ORDERS = ("original", "reversed")


def prepare_pairwise_release_projection(value: Any) -> dict[str, Any]:
    """Seal the reviewed provenance and job digests before exporting any votes."""
    fields = {"study", "plan", "human_review_request"}
    request = _fields(value, fields, fields)
    _bounded(request, PAIRWISE_RELEASE_PREPARE_BYTES)
    human, judge = _study(_fields(request["study"], _STUDY, _STUDY))
    original = request["human_review_request"]
    if prepare_human_review(original)["fingerprint"] != human["fingerprint"]:
        raise ArtifactError("calibration_suite_pairwise_review_source_mismatch")
    qualification = _fields(request["plan"], _PLAN_FIELDS, _PLAN_FIELDS)
    if qualification != _seal_qualification(
        human, judge, qualification["groups"], qualification["policy"]
    ):
        raise ArtifactError("pairwise_qualification_plan_pin_mismatch")
    sources = set(human["sources"])
    if original["schema"] == CAPTURE_REQUEST_SCHEMA:
        for arm in original["sources"]:
            sources.update(
                (arm["capture"]["result_sha256"], arm["capture"]["fixture_sha256"])
            )
    compact = {
        **{key: human[key] for key in _HUMAN_FIELDS - {"items"}},
        "items": [
            {
                **item,
                "view": {key: item["view"][key] for key in ("id", "evidence_sha256")},
            }
            for item in human["items"]
        ],
    }
    jobs = {
        item["row_id"]: {
            order: _job(judge, item, order)["fingerprint"] for order in _ORDERS
        }
        for item in human["items"]
    }
    body = {
        "schema": PROJECTION_SCHEMA,
        "human": compact,
        "judge": judge["judge"],
        "qualification": qualification,
        "jobs": jobs,
        "sources": sorted(sources),
    }
    return {**body, "fingerprint": _fingerprint(body)}


def _projection(value: Any, expected: Any) -> dict[str, Any]:
    fields = _PROJECTION_FIELDS | {"fingerprint"}
    projection = _fields(value, fields, fields)
    if (
        projection["schema"] != PROJECTION_SCHEMA
        or projection["fingerprint"] != _pin(expected)
        or _fingerprint({key: projection[key] for key in _PROJECTION_FIELDS})
        != expected
    ):
        raise ArtifactError("pairwise_release_projection_pin_mismatch")
    human = _fields(projection["human"], _HUMAN_FIELDS, _HUMAN_FIELDS)
    _pin(human["fingerprint"])
    _identifier(human["review_id"])
    _proportion(human["agreement_tolerance"])
    sources, all_sources, items = (
        human["sources"],
        projection["sources"],
        human["items"],
    )
    if (
        not isinstance(sources, list)
        or len(sources) != 2
        or len({_pin(pin) for pin in sources}) != 2
        or not isinstance(all_sources, list)
        or not 2 <= len(all_sources) <= 6
        or all_sources != sorted({_pin(pin) for pin in all_sources})
        or set(sources) - set(all_sources)
        or not isinstance(items, list)
        or not 1 <= len(items) <= 128
    ):
        raise ArtifactError("invalid_pairwise_release_projection")
    row_ids, view_ids = set(), set()
    for item in items:
        _fields(item, _ITEM_FIELDS, _ITEM_FIELDS)
        view = _fields(
            item["view"], {"id", "evidence_sha256"}, {"id", "evidence_sha256"}
        )
        assignment = _fields(item["source_by_label"], {"A", "B"}, {"A", "B"})
        row_ids.add(_identifier(item["row_id"]))
        view_ids.add(_pin(view["id"]))
        _pin(view["evidence_sha256"])
        if {_pin(pin) for pin in assignment.values()} != set(sources):
            raise ArtifactError("invalid_pairwise_release_projection")
    if len(items) != len(row_ids) or len(items) != len(view_ids):
        raise ArtifactError("invalid_pairwise_release_projection")
    for orders in _fields(projection["jobs"], row_ids, row_ids).values():
        for pin in _fields(orders, set(_ORDERS), set(_ORDERS)).values():
            _pin(pin)
    return projection


def replay_pairwise_release(value: Any) -> dict[str, Any]:
    """Recompute the original report from an independently pinned compact plan."""
    fields = {
        "projection",
        "expected_projection_fingerprint",
        "receipts",
        "human_reviews",
    }
    request = _fields(value, fields, fields)
    _bounded(request, RECORD_BYTES)
    projection = _projection(
        request["projection"], request["expected_projection_fingerprint"]
    )
    human = projection["human"]
    judge = _seal_judge_plan(human, projection["judge"])
    plan = _fields(projection["qualification"], _PLAN_FIELDS, _PLAN_FIELDS)
    if plan != _seal_qualification(human, judge, plan["groups"], plan["policy"]):
        raise ArtifactError("pairwise_qualification_plan_pin_mismatch")

    def job_for(item: dict[str, Any], order: str) -> dict[str, Any]:
        return {
            "view": {"id": _view_id(judge, item["view"], order)},
            "fingerprint": projection["jobs"][item["row_id"]][order],
            "judge": judge["judge"],
        }

    report = _resolve_study(
        human, judge, request["receipts"], request["human_reviews"], job_for=job_for
    )
    return _qualify_study(plan, report)
