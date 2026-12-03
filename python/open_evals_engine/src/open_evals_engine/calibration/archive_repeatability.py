"""Rebuild portable repeatability evidence from a host's authorized run archive."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from ..artifacts import (
    PLAN_BYTES,
    ArtifactError,
    _bounded_number,
    _fingerprint,
    encode_artifact,
)
from ..judge_scores import _MAX_ROWS, _bounded, judge_score_response_fingerprint
from .archive_source import CalibrationArchiveIdentity, project_calibration_archive
from .judge_repeatability_projection import PROJECTION_SCHEMA, _seal_projection
from .judge_score_sources import _repeatability_policy, _repeatability_record
from .paired import _PIN, _exact, _identity
from .receipt_source import _RESPONSE
from .source_aliases import read_reserved_source_aliases

ARCHIVE_PLAN_SCHEMA = "open-evals-archived-judge-score-repeatability-plan-v1"
_LIMITS = {"score_threshold", "maximum_score_stddev", "maximum_decision_flip_pct"}
_COHORT = {"dataset_sha256", "instrument_sha256", "rows"}
ArchiveReader = Callable[[str], tuple[str, CalibrationArchiveIdentity, dict[str, Any]]]


def _seal_plan(value: Any) -> dict[str, Any]:
    plan = _exact(value, _LIMITS | _COHORT | {"schema", "trial_ids"})
    if plan["schema"] != ARCHIVE_PLAN_SCHEMA:
        raise ArtifactError("invalid_archived_judge_score_plan_schema")
    rows = plan["rows"]
    if not isinstance(rows, dict) or not 1 <= len(rows) <= _MAX_ROWS:
        raise ArtifactError("judge_score_plan_size_outside_limits")
    manifest = {_identity(row, _PIN): _identity(pin, _PIN) for row, pin in rows.items()}
    normalized = {
        **plan,
        **_repeatability_policy(plan),
        "rows": manifest,
        "score_threshold": _bounded_number(plan["score_threshold"], 0, 100),
        "dataset_sha256": _identity(plan["dataset_sha256"], _PIN),
        "instrument_sha256": _identity(plan["instrument_sha256"], _PIN),
    }
    return {"plan": normalized, "fingerprint": _fingerprint(normalized)}


def prepare_archived_repeatability(value: Any) -> dict[str, Any]:
    """Reserve matching owner-authorized previews before reading any scores."""
    _bounded(value, PLAN_BYTES)
    request = _exact(value, _LIMITS | {"previews"})
    previews = request["previews"]
    if not isinstance(previews, list) or not 5 <= len(previews) <= 20:
        raise ArtifactError("invalid_judge_score_repeatability_trial_count")
    cohort, slots = {}, []
    for raw in previews:
        preview = _exact(raw, _COHORT | {"id"})
        current = {key: preview[key] for key in _COHORT}
        if cohort and current != cohort:
            raise ArtifactError("archived_judge_score_preview_changed")
        cohort = current
        slots.append(preview["id"])
    return _seal_plan(
        {
            "schema": ARCHIVE_PLAN_SCHEMA,
            "trial_ids": slots,
            **cohort,
            **{name: request[name] for name in _LIMITS},
        }
    )


def collect_archived_repeatability(
    sealed: Any,
    retained_fingerprint: str,
    sources: Any,
    *,
    load_archive: ArchiveReader,
    is_run_id: Callable[[str], bool],
    receipt_source: str,
) -> dict[str, Any]:
    """Validate independent archived responses before emitting normalized scores."""
    _bounded(sealed, PLAN_BYTES)
    _bounded(sources, PLAN_BYTES)
    admitted = _exact(sealed, {"plan", "fingerprint"})
    complete = _seal_plan(admitted["plan"])
    pin = _identity(retained_fingerprint, _PIN)
    if complete["fingerprint"] != pin or encode_artifact(complete) != encode_artifact(
        admitted
    ):
        raise ArtifactError("archived_judge_score_plan_pin_mismatch")
    plan = complete["plan"]
    row_ids = sorted(plan["rows"])
    aliases = read_reserved_source_aliases(
        sources, row_ids=set(row_ids), slots=set(plan["trial_ids"]), is_run_id=is_run_id
    )
    sources_seen, responses, trials = set(), set(), []
    for slot in plan["trial_ids"]:
        run_id = aliases.runs[slot]
        checksum, identity, result = load_archive(run_id)
        _identity(checksum, _PIN)
        if (
            identity.run_id != run_id
            or identity.dataset_sha256 != plan["dataset_sha256"]
            or identity.calibration_slot != slot
        ):
            raise ArtifactError("archived_judge_score_run_changed")
        if checksum in sources_seen:
            raise ArtifactError("judge_score_calibration_archive_reused")
        sources_seen.add(checksum)
        rows = project_calibration_archive(
            result,
            identity=identity,
            row_aliases=aliases.rows,
            evaluator=aliases.evaluator,
            receipt_source=receipt_source,
            include_score=True,
        )
        scores = {}
        for alias, receipt in rows.items():
            response = _identity(receipt["response_id"], _RESPONSE)
            _identity(receipt["rubric_sha256"], _PIN)
            if response in responses:
                raise ArtifactError("judge_score_calibration_response_reused")
            responses.add(response)
            score = _bounded_number(receipt["score"], 0, 100)
            if (
                receipt["cached"] is not False
                or receipt["evidence_sha256"] != plan["rows"][alias]
                or receipt["instrument_sha256"] != plan["instrument_sha256"]
                or receipt["passed"] != (score >= plan["score_threshold"])
            ):
                raise ArtifactError("archived_judge_score_measurement_mismatch")
            scores[alias] = score
        trials.append({"report_fingerprint": checksum, "scores": scores})

    record = _repeatability_record(
        plan_pin=pin,
        policy={**plan, "trial_ids": [f"trial-{i + 1}" for i in range(len(trials))]},
        threshold=plan["score_threshold"],
        row_ids=row_ids,
        source_pins=[trial["report_fingerprint"] for trial in trials],
        measurements=[trial["scores"] for trial in trials],
    )
    return _seal_projection(
        {
            "schema": PROJECTION_SCHEMA,
            "calibration_plan_fingerprint": pin,
            "original_record_fingerprint": record["fingerprint"],
            "row_ids": row_ids,
            **{key: plan[key] for key in _LIMITS},
            "trials": trials,
            "source_fingerprints": sorted(
                sources_seen
                | {judge_score_response_fingerprint(response) for response in responses}
            ),
            "evidence_fingerprints": sorted(set(plan["rows"].values())),
        }
    )


def bind_archived_repeatability(
    submission: dict[str, Any],
    reservation: Any,
    *,
    load_archive: ArchiveReader,
    is_run_id: Callable[[str], bool],
    receipt_source: str,
) -> dict[str, str]:
    """Recover canonical row identity only when the owner archives reproduce the export."""
    if "projection" not in submission:
        raise ArtifactError("archive_binding_requires_projected_repeatability")
    value = _exact(reservation, {"sealed", "expected_plan_fingerprint", "sources"})
    rebuilt = collect_archived_repeatability(
        value["sealed"],
        value["expected_plan_fingerprint"],
        value["sources"],
        load_archive=load_archive,
        is_run_id=is_run_id,
        receipt_source=receipt_source,
    )
    if submission["expected_projection_fingerprint"] != rebuilt[
        "fingerprint"
    ] or encode_artifact(submission["projection"]) != encode_artifact(
        rebuilt["projection"]
    ):
        raise ArtifactError("calibration_archive_input_mismatch")
    return {alias: row for row, alias in value["sources"]["rows"].items()}
